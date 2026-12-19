import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/db/dexie';
import {
  assembleLocalFileBlob,
  createOfflineVehicleAndEntry,
  recordOfflineExit,
  recordOfflinePayment,
  stageOfflineFile,
} from '../src/db/offlineMutations';

describe('Offline IndexedDB persistence & transactional outbox', () => {
  const facilityId = '11111111-1111-4111-8111-111111111111';
  const slotId = '22222222-2222-4222-8222-222222222222';
  const rateId = '33333333-3333-4333-8333-333333333333';

  beforeEach(async () => {
    await db.delete();
    await db.open();
    await db.slots.put({
      id: slotId,
      zoneId: '44444444-4444-4444-8444-444444444444',
      slotNumber: 'B1-A-001',
      vehicleType: 'CAR',
      status: 'AVAILABLE',
      version: 1,
    });
    await db.rates.put({
      id: rateId,
      facilityId,
      vehicleType: 'CAR',
      name: 'Car Standard',
      currency: 'INR',
      gracePeriodMins: 0,
      baseFee: 50,
      hourlyRate: 30,
      dailyMaxRate: 300,
      isActive: true,
    });
  });

  it('registers vehicle, parks, prevents duplicate session, records offline payment as RECORDED_LOCALLY, and exits', async () => {
    const entry = await createOfflineVehicleAndEntry({
      facilityId,
      slotId,
      registrationNumber: 'KA 01 AB 1234',
      vehicleType: 'CAR',
      brand: 'Hyundai',
      model: 'i20',
      color: 'White',
      ownerName: 'Aarav Sharma',
      ownerPhone: '+91 9876543210',
    });

    expect(entry.session.registrationNumber).toBe('KA01AB1234');
    expect(entry.session.syncStatus).toBe('PENDING');
    expect(entry.session.qrPublicToken.length).toBeGreaterThan(20);

    // Outbox contains dependent items: VEHICLE_OWNER -> VEHICLE -> PARKING_SESSION
    const outbox = await db.outbox.toArray();
    expect(outbox).toHaveLength(3);
    expect(outbox.every((o) => o.syncStatus === 'PENDING')).toBe(true);

    // Duplicate active session for same vehicle is prevented offline
    const slot2 = '22222222-2222-4222-8222-222222222223';
    await db.slots.put({
      id: slot2,
      zoneId: '44444444-4444-4444-8444-444444444444',
      slotNumber: 'B1-A-002',
      vehicleType: 'CAR',
      status: 'AVAILABLE',
      version: 1,
    });

    await expect(
      createOfflineVehicleAndEntry({
        facilityId,
        slotId: slot2,
        registrationNumber: 'KA01AB1234',
        vehicleType: 'CAR',
        ownerName: 'Aarav Sharma',
        ownerPhone: '+91 9876543210',
      })
    ).rejects.toThrow(/already has an active parking session/i);

    // Record offline payment — MUST stay RECORDED_LOCALLY (never verified offline)
    const payRes = await recordOfflinePayment({
      sessionId: entry.session.id,
      method: 'ONLINE_GATEWAY',
      amount: 50,
    });
    expect(payRes.verificationState).toBe('RECORDED_LOCALLY');

    const exitRes = await recordOfflineExit(entry.session.id, 0);
    expect(exitRes.finalAmount).toBeGreaterThanOrEqual(0);
    const updatedSlot = await db.slots.get(slotId);
    expect(updatedSlot?.status).toBe('AVAILABLE');

    // Verify Payments & Receipts queries (including updatedAt index) succeed without throwing
    const paymentsOrdered = await db.payments.orderBy('updatedAt').reverse().toArray();
    const txOrdered = await db.paymentTransactions.orderBy('recordedAt').reverse().toArray();
    expect(paymentsOrdered).toHaveLength(1);
    expect(txOrdered).toHaveLength(1);
  });

  it('stages offline file chunks with SHA-256 checksum and reassembles for offline preview', async () => {
    const content = new TextEncoder().encode('Offline PDF/Text Inspection Report');
    const file = new File([content], 'inspection.txt', { type: 'text/plain' });

    const staged = await stageOfflineFile(file, {});
    expect(staged.sha256Checksum).toHaveLength(64);
    expect(staged.hasLocalBlob).toBe(true);

    const blob = await assembleLocalFileBlob(staged.id);
    expect(blob).not.toBeNull();
    expect(await blob!.text()).toBe('Offline PDF/Text Inspection Report');
  });
});
