import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  Car,
  ParkingCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Wallet,
  Clock,
  AlertOctagon,
  Database,
  Cloud,
} from 'lucide-react';
import { db } from '../../db/dexie';
import { apiFetch, apiUrl } from '../../api/client';
import { syncEngine, type SyncStatusState } from '../../sync/syncEngine';
import { Badge, Card, CardContent, CardHeader } from '../../components/ui';

interface ServerOverview {
  metrics: {
    totalCapacity: number;
    occupiedSlots: number;
    availableSlots: number;
    parkedVehicles: number;
    todayEntries: number;
    todayExits: number;
    todayRecordedPaymentsTotal: number;
    pendingPaymentsCount: number;
    pendingSyncCount: number;
    failedSyncCount: number;
    conflictSyncCount: number;
    lastCloudSyncAt: string | null;
  };
}

export function DashboardPage() {
  const [syncState, setSyncState] = useState<SyncStatusState>(syncEngine.getState());
  const [serverHealth, setServerHealth] = useState<{
    status: string;
    dbOk: boolean;
    storageDriver: string;
  } | null>(null);
  const [serverMetrics, setServerMetrics] = useState<ServerOverview['metrics'] | null>(null);

  useEffect(() => syncEngine.subscribe(setSyncState), []);

  // Offline-first metrics computed directly from IndexedDB
  const localStats = useLiveQuery(async () => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const dayIso = startOfDay.toISOString();

    const [slots, sessions, payments, txs, pendingOps, failedOps, conflictOps, facility] =
      await Promise.all([
        db.slots.toArray(),
        db.parkingSessions.toArray(),
        db.payments.toArray(),
        db.paymentTransactions.toArray(),
        db.outbox.where('syncStatus').equals('PENDING').count(),
        db.outbox.where('syncStatus').equals('FAILED').count(),
        db.outbox.where('syncStatus').equals('CONFLICT').count(),
        db.facilities.toCollection().first(),
      ]);

    const occupiedSlots = slots.filter((s) => s.status === 'OCCUPIED').length;
    const availableSlots = slots.filter((s) => s.status === 'AVAILABLE').length;
    const parkedVehicles = sessions.filter((s) => s.parkingStatus === 'PARKED').length;
    const todayEntries = sessions.filter((s) => s.entryTime >= dayIso).length;
    const todayExits = sessions.filter((s) => s.exitTime && s.exitTime >= dayIso).length;
    const todayRecordedPaymentsTotal = txs
      .filter((t) => t.transactionType === 'PAYMENT' && t.recordedAt >= dayIso)
      .reduce((sum, t) => sum + t.amount, 0);
    const pendingPaymentsCount = payments.filter((p) =>
      ['UNPAID', 'PARTIALLY_PAID', 'OVERDUE'].includes(p.paymentStatus)
    ).length;

    return {
      facilityName: facility?.name ?? 'Basement Facility (Local Cache)',
      totalCapacity: slots.length || facility?.totalCapacity || 0,
      occupiedSlots,
      availableSlots,
      parkedVehicles,
      todayEntries,
      todayExits,
      todayRecordedPaymentsTotal,
      pendingPaymentsCount,
      pendingOps,
      failedOps,
      conflictOps,
    };
  }, []);

  useEffect(() => {
    let active = true;
    async function loadServer() {
      if (!syncState.localServerReachable) return;
      try {
        const [health, overview] = await Promise.all([
          fetch(apiUrl('/api/v1/health')).then((r) => r.json()) as Promise<{
            status: string;
            database: { ok: boolean };
            storage: { driver: string };
          }>,
          apiFetch<ServerOverview>('/api/v1/facilities/overview'),
        ]);
        if (!active) return;
        setServerHealth({
          status: health.status,
          dbOk: health.database.ok,
          storageDriver: health.storage.driver,
        });
        setServerMetrics(overview.metrics);
      } catch {
        // Stay on IndexedDB metrics gracefully
      }
    }
    void loadServer();
    return () => {
      active = false;
    };
  }, [syncState.localServerReachable, syncState.lastSuccessfulSyncAt]);

  const m = localStats;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-900">
            {m?.facilityName ?? 'Parking Operations Dashboard'}
          </h2>
          <p className="text-sm text-slate-500">
            Local-first state backed by IndexedDB and basement PostgreSQL
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Badge tone={syncState.localServerReachable ? 'success' : 'warning'}>
            Local Server: {syncState.localServerReachable ? 'Connected' : 'Offline Cache Mode'}
          </Badge>
          <Badge tone={serverHealth?.dbOk ? 'success' : 'neutral'}>
            PostgreSQL: {serverHealth ? (serverHealth.dbOk ? 'Healthy' : 'Degraded') : 'Unknown (Offline)'}
          </Badge>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          title="Total / Available Slots"
          value={`${m?.availableSlots ?? 0} / ${m?.totalCapacity ?? 0}`}
          sub={`${m?.occupiedSlots ?? 0} occupied`}
          icon={<ParkingCircle className="h-5 w-5 text-teal-700" />}
        />
        <KpiCard
          title="Currently Parked Vehicles"
          value={String(m?.parkedVehicles ?? 0)}
          sub="Active sessions"
          icon={<Car className="h-5 w-5 text-amber-600" />}
        />
        <KpiCard
          title="Today's Entries / Exits"
          value={`${m?.todayEntries ?? 0} / ${m?.todayExits ?? 0}`}
          sub="Local + synced movements"
          icon={
            <span className="flex items-center gap-0.5 text-emerald-600">
              <ArrowDownLeft className="h-4 w-4" />
              <ArrowUpRight className="h-4 w-4" />
            </span>
          }
        />
        <KpiCard
          title="Today's Recorded Payments"
          value={`₹${(m?.todayRecordedPaymentsTotal ?? 0).toFixed(2)}`}
          sub={`${m?.pendingPaymentsCount ?? 0} unpaid / partial`}
          icon={<Wallet className="h-5 w-5 text-emerald-600" />}
        />
      </div>

      {/* Sync & Infrastructure Status */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Clock className="h-4 w-4 text-amber-600" /> Device Outbox Queue
            </h3>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-slate-600">Pending Submissions</span>
              <span className="font-semibold text-amber-700">{m?.pendingOps ?? 0}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Failed Syncs</span>
              <span className="font-semibold text-red-600">{m?.failedOps ?? 0}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Conflicts Awaiting Review</span>
              <span className="font-semibold text-red-600">{m?.conflictOps ?? 0}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Database className="h-4 w-4 text-teal-700" /> Basement Server & DB
            </h3>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-slate-600">Server Status</span>
              <span className="font-semibold">{serverHealth?.status ?? 'DISCONNECTED'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Object Storage Driver</span>
              <span className="font-semibold uppercase">{serverHealth?.storageDriver ?? 'N/A'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Server Cloud Outbox Pending</span>
              <span className="font-semibold">{serverMetrics?.pendingSyncCount ?? '—'}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Cloud className="h-4 w-4 text-teal-600" /> Cloud Synchronization
            </h3>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-slate-600">Last Device → Local Sync</span>
              <span className="font-medium">
                {syncState.lastSuccessfulSyncAt
                  ? new Date(syncState.lastSuccessfulSyncAt).toLocaleString()
                  : 'Pending'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Last Local → Cloud Sync</span>
              <span className="font-medium">
                {serverMetrics?.lastCloudSyncAt
                  ? new Date(serverMetrics.lastCloudSyncAt).toLocaleString()
                  : 'Offline / Not Synced'}
              </span>
            </div>
            {serverMetrics && (serverMetrics.failedSyncCount > 0 || serverMetrics.conflictSyncCount > 0) && (
              <div className="flex items-center gap-1.5 rounded bg-red-50 p-2 text-xs text-red-700">
                <AlertOctagon className="h-4 w-4 shrink-0" />
                {serverMetrics.failedSyncCount + serverMetrics.conflictSyncCount} server sync item(s) need attention
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function KpiCard({
  title,
  value,
  sub,
  icon,
}: {
  title: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
}) {
  return (
    <Card>
      <CardContent className="flex items-start justify-between">
        <div>
          <p className="text-xs font-medium text-slate-500">{title}</p>
          <p className="mt-1 text-2xl font-bold text-slate-900">{value}</p>
          <p className="mt-0.5 text-xs text-slate-500">{sub}</p>
        </div>
        <div className="rounded-lg bg-slate-100 p-2.5">{icon}</div>
      </CardContent>
    </Card>
  );
}
