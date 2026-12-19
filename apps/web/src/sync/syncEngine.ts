import { calculateNextRetryDelayMs, ENTITY_SYNC_PRIORITY } from '@parking/shared';
import { db, type OutboxItem } from '../db/dexie';
import { apiFetch, apiUrl, getDeviceCredentials, getStoredAuth } from '../api/client';

export interface SyncStatusState {
  browserOnline: boolean;
  localServerReachable: boolean;
  isSyncing: boolean;
  lastSuccessfulSyncAt: string | null;
  lastError: string | null;
}

type Listener = (state: SyncStatusState) => void;

class OfflineSyncEngine {
  private state: SyncStatusState = {
    browserOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    localServerReachable: false,
    isSyncing: false,
    lastSuccessfulSyncAt: null,
    lastError: null,
  };

  private listeners = new Set<Listener>();
  private intervalId: number | null = null;
  private started = false;
  private resyncRequested = false;
  private resyncForce = false;

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener({ ...this.state });
    }
  }

  getState(): SyncStatusState {
    return { ...this.state };
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    // 1. Recover any items left in PROCESSING after tab close / crash
    await db.outbox
      .where('syncStatus')
      .equals('PROCESSING')
      .modify({ syncStatus: 'PENDING', updatedAt: new Date().toISOString() });

    const meta = await db.syncMeta.get('lastSuccessfulSyncAt');
    if (meta && typeof meta.value === 'string') {
      this.state.lastSuccessfulSyncAt = meta.value;
    }

    // 2. Attach browser network & visibility listeners (never rely solely on Background Sync API)
    window.addEventListener('online', this.handleReconnect);
    window.addEventListener('offline', this.handleOffline);
    window.addEventListener('focus', this.handleFocus);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void this.runSyncCycle(true);
      }
    });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data?.type === 'SYNC_NOW') {
          void this.runSyncCycle(true);
        }
      });
    }

    // 3. Initial probe & automatic background sweep every 5s
    await this.runSyncCycle(true);
    this.intervalId = window.setInterval(() => {
      void this.runSyncCycle(false);
    }, 5_000);
  }

  stop(): void {
    if (this.intervalId) clearInterval(this.intervalId);
    window.removeEventListener('online', this.handleReconnect);
    window.removeEventListener('offline', this.handleOffline);
    window.removeEventListener('focus', this.handleFocus);
    this.started = false;
  }

  private handleReconnect = () => {
    this.state.browserOnline = true;
    this.emit();
    void this.runSyncCycle(true);
  };

  private handleFocus = () => {
    if (navigator.onLine) {
      void this.runSyncCycle(true);
    }
  };

  private handleOffline = () => {
    this.state.browserOnline = false;
    this.state.localServerReachable = false;
    this.emit();
  };

  async probeLocalServer(): Promise<boolean> {
    try {
      const res = await fetch(apiUrl('/api/v1/health'), {
        method: 'GET',
        signal: AbortSignal.timeout(3000),
      });
      this.state.localServerReachable = res.ok;
      this.emit();
      return res.ok;
    } catch {
      this.state.localServerReachable = false;
      this.emit();
      return false;
    }
  }

  async runSyncCycle(force = false): Promise<void> {
    if (this.state.isSyncing) {
      this.resyncRequested = true;
      this.resyncForce = this.resyncForce || force;
      return;
    }
    this.state.browserOnline = navigator.onLine;

    const wasReachable = this.state.localServerReachable;
    const reachable = await this.probeLocalServer();
    if (!reachable) return;

    // If local server just came back online, immediately bypass retry backoff
    const effectiveForce = force || !wasReachable;

    const auth = await getStoredAuth();
    const device = await getDeviceCredentials();
    if (!auth?.accessToken || !device) return;

    this.state.isSyncing = true;
    this.state.lastError = null;
    this.emit();

    try {
      const nowIso = new Date().toISOString();
      const candidates = await db.outbox
        .where('syncStatus')
        .anyOf('PENDING', 'FAILED')
        .toArray();

      const eligible = candidates
        .filter((item) => effectiveForce || !item.nextRetryAt || item.nextRetryAt <= nowIso)
        .sort((a, b) => {
          const prioA = ENTITY_SYNC_PRIORITY[a.entityType] ?? 99;
          const prioB = ENTITY_SYNC_PRIORITY[b.entityType] ?? 99;
          if (prioA !== prioB) return prioA - prioB;
          return a.createdAt.localeCompare(b.createdAt);
        });

      // Separate file uploads from transactional JSON operations
      const dataOps: OutboxItem[] = [];
      const fileOps: OutboxItem[] = [];

      for (const op of eligible) {
        if (op.dependsOnId) {
          const parent = await db.outbox.get(op.dependsOnId);
          if (parent && parent.syncStatus !== 'SYNCED') {
            continue; // Wait until parent is synced
          }
        }
        if (op.entityType === 'FILE_METADATA' && op.operationType === 'FILE_UPLOAD') {
          fileOps.push(op);
        } else {
          dataOps.push(op);
        }
      }

      // 1. Push transactional data operations
      if (dataOps.length > 0) {
        await db.outbox
          .where('id')
          .anyOf(dataOps.map((d) => d.id))
          .modify({ syncStatus: 'PROCESSING', updatedAt: new Date().toISOString() });

        const response = await apiFetch<{
          results: Array<{
            operationId: string;
            status: 'SYNCED' | 'FAILED' | 'CONFLICT';
            error?: string;
            conflictReason?: string;
            serverRecord?: Record<string, unknown>;
          }>;
        }>('/api/v1/sync/push', {
          method: 'POST',
          body: JSON.stringify({
            deviceId: auth.device.id,
            operations: dataOps.map((op) => ({
              id: op.id,
              idempotencyKey: op.idempotencyKey,
              entityType: op.entityType,
              entityId: op.entityId,
              operationType: op.operationType,
              dependsOnId: op.dependsOnId ?? null,
              payloadVersion: op.payloadVersion,
              payload: op.payload,
              createdAt: op.createdAt,
            })),
          }),
        });

        for (const r of response.results) {
          const existing = await db.outbox.get(r.operationId);
          if (!existing) continue;

          if (r.status === 'SYNCED') {
            await db.outbox.update(r.operationId, {
              syncStatus: 'SYNCED',
              lastError: null,
              updatedAt: new Date().toISOString(),
            });
            await markEntitySynced(existing.entityType, existing.entityId);
          } else if (r.status === 'CONFLICT') {
            await db.outbox.update(r.operationId, {
              syncStatus: 'CONFLICT',
              conflictReason: r.conflictReason ?? 'Conflict detected by local server',
              serverRecord: r.serverRecord ?? null,
              updatedAt: new Date().toISOString(),
            });
          } else {
            const delay = calculateNextRetryDelayMs(existing.retryCount);
            await db.outbox.update(r.operationId, {
              syncStatus: 'FAILED',
              retryCount: existing.retryCount + 1,
              nextRetryAt: new Date(Date.now() + delay).toISOString(),
              lastError: r.error ?? 'Sync failed',
              updatedAt: new Date().toISOString(),
            });
          }
        }
      }

      // 2. Push resumable chunked file uploads
      for (const fileOp of fileOps) {
        await this.syncFileOperation(fileOp);
      }

      // 3. Pull authoritative facility/slots/rates/records into IndexedDB
      await this.pullFromLocalServer();

      const syncedAt = new Date().toISOString();
      this.state.lastSuccessfulSyncAt = syncedAt;
      await db.syncMeta.put({ key: 'lastSuccessfulSyncAt', value: syncedAt, updatedAt: syncedAt });
    } catch (err) {
      this.state.lastError = err instanceof Error ? err.message : 'Sync interrupted';
    } finally {
      this.state.isSyncing = false;
      this.emit();
      if (this.resyncRequested) {
        const nextForce = this.resyncForce;
        this.resyncRequested = false;
        this.resyncForce = false;
        void this.runSyncCycle(nextForce);
      }
    }
  }

  private async syncFileOperation(op: OutboxItem): Promise<void> {
    const meta = await db.files.get(op.entityId);
    if (!meta) {
      await db.outbox.update(op.id, { syncStatus: 'FAILED', lastError: 'File metadata missing locally' });
      return;
    }

    try {
      await db.outbox.update(op.id, { syncStatus: 'PROCESSING', updatedAt: new Date().toISOString() });

      const initRes = await apiFetch<{ file: { uploadedChunks: number } }>('/api/v1/files/init', {
        method: 'POST',
        body: JSON.stringify({
          fileId: meta.id,
          originalName: meta.originalName,
          mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes,
          sha256Checksum: meta.sha256Checksum,
          totalChunks: meta.totalChunks,
          vehicleId: meta.vehicleId ?? undefined,
          sessionId: meta.sessionId ?? undefined,
        }),
      });

      const startChunk = initRes.file?.uploadedChunks ?? 0;
      const chunks = await db.fileChunks.where('fileId').equals(meta.id).sortBy('chunkIndex');

      for (const chunk of chunks) {
        if (chunk.chunkIndex < startChunk) continue;
        const buf = await chunk.data.arrayBuffer();
        await apiFetch(`/api/v1/files/${meta.id}/chunk/${chunk.chunkIndex}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: buf,
          rawBody: true,
        });
        await db.files.update(meta.id, {
          uploadedChunks: chunk.chunkIndex + 1,
          uploadStatus: 'UPLOADING_LOCAL',
        });
      }

      await apiFetch(`/api/v1/files/${meta.id}/complete`, { method: 'POST' });

      await db.files.update(meta.id, {
        uploadStatus: 'STORED_LOCAL',
        syncStatus: 'SYNCED',
      });
      await db.outbox.update(op.id, {
        syncStatus: 'SYNCED',
        lastError: null,
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      const delay = calculateNextRetryDelayMs(op.retryCount);
      await db.outbox.update(op.id, {
        syncStatus: 'FAILED',
        retryCount: op.retryCount + 1,
        nextRetryAt: new Date(Date.now() + delay).toISOString(),
        lastError: err instanceof Error ? err.message : 'File upload failed',
        updatedAt: new Date().toISOString(),
      });
    }
  }

  async pullFromLocalServer(): Promise<void> {
    const data = await apiFetch<{
      facilities?: Array<{
    id: string;
    code: string;
    name: string;
    address?: string | null;
    localOriginUrl: string;
    totalCapacity: number;
    updatedAt: string;
    qrIdentifiers: Array<{ publicToken: string }>;
    zones: Array<{
      id: string;
      facilityId: string;
      code: string;
      name: string;
      floorLevel: string;
      capacity: number;
      qrIdentifiers: Array<{ publicToken: string }>;
      slots: Array<{
        id: string;
        zoneId: string;
        slotNumber: string;
        vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
        status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED' | 'MAINTENANCE';
        version: number;
      }>;
    }>;
    rates: Array<{
      id: string;
      facilityId: string;
      vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
      name: string;
      currency: string;
      gracePeriodMins: number;
      baseFee: string | number;
      hourlyRate: string | number;
      dailyMaxRate: string | number;
      isActive: boolean;
    }>;
  }>;
  facility: {
        id: string;
        code: string;
        name: string;
        address?: string | null;
        localOriginUrl: string;
        totalCapacity: number;
        updatedAt: string;
        qrIdentifiers: Array<{ publicToken: string }>;
        zones: Array<{
          id: string;
          facilityId: string;
          code: string;
          name: string;
          floorLevel: string;
          capacity: number;
          qrIdentifiers: Array<{ publicToken: string }>;
          slots: Array<{
            id: string;
            zoneId: string;
            slotNumber: string;
            vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
            status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED' | 'MAINTENANCE';
            version: number;
          }>;
        }>;
        rates: Array<{
          id: string;
          facilityId: string;
          vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
          name: string;
          currency: string;
          gracePeriodMins: number;
          baseFee: string | number;
          hourlyRate: string | number;
          dailyMaxRate: string | number;
          isActive: boolean;
        }>;
      } | null;
      vehicles: Array<{
        id: string;
        registrationNumber: string;
        vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
        brand?: string | null;
        model?: string | null;
        color?: string | null;
        ownerId: string;
        version: number;
        syncStatus: 'PENDING' | 'PROCESSING' | 'SYNCED' | 'FAILED' | 'CONFLICT';
        updatedAt: string;
        owner: { id: string; fullName: string; phoneLast4: string };
      }>;
      sessions: Array<{
        id: string;
        sessionCode: string;
        facilityId: string;
        vehicleId: string;
        slotId: string;
        rateId: string;
        rateSnapshot: any;
        entryTime: string;
        exitTime?: string | null;
        durationMinutes?: number | null;
        calculatedFee: number;
        discountAmount: number;
        finalAmount: number;
        parkingStatus: 'PARKED' | 'EXITED' | 'CANCELLED';
        paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'REFUNDED' | 'OVERDUE';
        version: number;
        syncStatus: 'PENDING' | 'PROCESSING' | 'SYNCED' | 'FAILED' | 'CONFLICT';
        updatedAt: string;
        slot: { slotNumber: string };
        qrIdentifier?: { publicToken: string } | null;
      }>;
      payments: Array<{
        id: string;
        sessionId: string;
        receiptNumber: string;
        amountDue: number;
        amountPaid: number;
        amountRefunded: number;
        currency: string;
        paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'REFUNDED' | 'OVERDUE';
        version: number;
        syncStatus: 'PENDING' | 'PROCESSING' | 'SYNCED' | 'FAILED' | 'CONFLICT';
        updatedAt: string;
        transactions: Array<{
          id: string;
          paymentId: string;
          idempotencyKey: string;
          transactionType: 'CHARGE' | 'PAYMENT' | 'REFUND' | 'ADJUSTMENT';
          method: 'CASH' | 'OFFLINE_CARD_TERMINAL' | 'OFFLINE_UPI_MANUAL' | 'CORPORATE_VOUCHER' | 'ONLINE_GATEWAY';
          amount: number;
          verificationState: 'RECORDED_LOCALLY' | 'VERIFIED' | 'FAILED_VERIFICATION';
          externalReference?: string | null;
          notes?: string | null;
          recordedAt: string;
          syncStatus: 'PENDING' | 'PROCESSING' | 'SYNCED' | 'FAILED' | 'CONFLICT';
        }>;
      }>;
    }>('/api/v1/sync/pull');

    // Never overwrite local entities that have unsynced outbox items pending!
    const activePendingEntityIds = new Set(
      (await db.outbox.where('syncStatus').anyOf('PENDING', 'PROCESSING', 'FAILED', 'CONFLICT').toArray()).map(
        (o) => o.entityId
      )
    );

    await db.transaction(
      'rw',
      [
        db.facilities,
        db.zones,
        db.slots,
        db.rates,
        db.vehicles,
        db.parkingSessions,
        db.payments,
        db.paymentTransactions,
      ],
      async () => {
        const facilityList = data.facilities && data.facilities.length > 0
          ? data.facilities
          : data.facility
            ? [data.facility]
            : [];

        for (const fac of facilityList) {
          await db.facilities.put({
            id: fac.id,
            code: fac.code,
            name: fac.name,
            address: fac.address,
            localOriginUrl: fac.localOriginUrl,
            totalCapacity: fac.totalCapacity,
            qrPublicToken: fac.qrIdentifiers[0]?.publicToken ?? `FAC-${fac.code}`,
            updatedAt: fac.updatedAt,
          });
          for (const z of fac.zones) {
            await db.zones.put({
              id: z.id,
              facilityId: z.facilityId,
              code: z.code,
              name: z.name,
              floorLevel: z.floorLevel,
              capacity: z.capacity,
              qrPublicToken: z.qrIdentifiers[0]?.publicToken ?? null,
            });
            for (const s of z.slots) {
              await db.slots.put(s);
            }
          }
          for (const r of fac.rates) {
            await db.rates.put({
              ...r,
              baseFee: Number(r.baseFee),
              hourlyRate: Number(r.hourlyRate),
              dailyMaxRate: Number(r.dailyMaxRate),
            });
          }
        }

        const vehicleMap = new Map<string, { registrationNumber: string; vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL'; ownerName: string }>();
        for (const v of data.vehicles) {
          vehicleMap.set(v.id, {
            registrationNumber: v.registrationNumber,
            vehicleType: v.vehicleType,
            ownerName: v.owner.fullName,
          });
          if (activePendingEntityIds.has(v.id)) continue;
          await db.vehicles.put({
            id: v.id,
            registrationNumber: v.registrationNumber,
            vehicleType: v.vehicleType,
            brand: v.brand,
            model: v.model,
            color: v.color,
            ownerId: v.ownerId,
            ownerName: v.owner.fullName,
            ownerPhoneLast4: v.owner.phoneLast4,
            version: v.version,
            syncStatus: v.syncStatus,
            updatedAt: v.updatedAt,
          });
        }

        for (const s of data.sessions) {
          if (activePendingEntityIds.has(s.id)) continue;
          const veh = vehicleMap.get(s.vehicleId);
          await db.parkingSessions.put({
            id: s.id,
            sessionCode: s.sessionCode,
            facilityId: s.facilityId,
            vehicleId: s.vehicleId,
            registrationNumber: veh?.registrationNumber ?? 'UNKNOWN',
            vehicleType: veh?.vehicleType ?? 'CAR',
            ownerName: veh?.ownerName ?? '',
            slotId: s.slotId,
            slotNumber: s.slot?.slotNumber ?? '',
            rateId: s.rateId,
            rateSnapshot: s.rateSnapshot,
            entryTime: s.entryTime,
            exitTime: s.exitTime,
            durationMinutes: s.durationMinutes,
            calculatedFee: s.calculatedFee,
            discountAmount: s.discountAmount,
            finalAmount: s.finalAmount,
            parkingStatus: s.parkingStatus,
            paymentStatus: s.paymentStatus,
            qrPublicToken: s.qrIdentifier?.publicToken ?? '',
            version: s.version,
            syncStatus: s.syncStatus,
            updatedAt: s.updatedAt,
          });
        }

        for (const p of data.payments) {
          if (!activePendingEntityIds.has(p.id)) {
            await db.payments.put({
              id: p.id,
              sessionId: p.sessionId,
              receiptNumber: p.receiptNumber,
              amountDue: p.amountDue,
              amountPaid: p.amountPaid,
              amountRefunded: p.amountRefunded,
              currency: p.currency,
              paymentStatus: p.paymentStatus,
              version: p.version,
              syncStatus: p.syncStatus,
              updatedAt: p.updatedAt,
            });
          }
          for (const t of p.transactions) {
            if (!activePendingEntityIds.has(t.id)) {
              await db.paymentTransactions.put(t);
            }
          }
        }
      }
    );
  }
}

async function markEntitySynced(entityType: string, entityId: string): Promise<void> {
  if (entityType === 'VEHICLE') await db.vehicles.update(entityId, { syncStatus: 'SYNCED' });
  if (entityType === 'VEHICLE_OWNER') await db.vehicleOwners.update(entityId, { syncStatus: 'SYNCED' });
  if (entityType === 'PARKING_SESSION') await db.parkingSessions.update(entityId, { syncStatus: 'SYNCED' });
  if (entityType === 'PAYMENT') await db.payments.update(entityId, { syncStatus: 'SYNCED' });
  if (entityType === 'PAYMENT_TRANSACTION') {
    await db.paymentTransactions.update(entityId, { syncStatus: 'SYNCED' });
  }
}

export const syncEngine = new OfflineSyncEngine();
