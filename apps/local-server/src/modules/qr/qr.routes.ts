import { Router, type Request, type Response } from 'express';
import { getPrismaClient } from '@parking/database';
import { calculateParkingFee, PERMISSIONS, hasPermission, type RateSnapshot } from '@parking/shared';
import { requireAuth, requireDevice } from '../../middleware/auth.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';

export const qrRouter = Router();

/**
 * Permanent Facility QR Resolution (non-PII aggregate status only).
 * Works over basement LAN without internet and without exposing any vehicle/owner PII.
 */
qrRouter.get('/facility/:token', async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const token = paramStr(req, 'token').trim();

    const qr = await prisma.qRIdentifier.findFirst({
      where: { publicToken: token, qrType: 'PERMANENT_FACILITY', isActive: true },
      include: {
        facility: {
          include: {
            zones: {
              include: {
                slots: { select: { id: true, status: true, vehicleType: true } },
              },
            },
            rates: { where: { isActive: true } },
          },
        },
      },
    });

    if (!qr || !qr.facility) {
      throw new AppError(404, 'QR_NOT_FOUND', `Invalid or inactive permanent facility QR: ${token}`);
    }

    const slots = qr.facility.zones.flatMap((z) => z.slots);
    const totalSlots = slots.length;
    const availableSlots = slots.filter((s) => s.status === 'AVAILABLE').length;
    const occupiedSlots = slots.filter((s) => s.status === 'OCCUPIED').length;

    res.json({
      qrType: 'PERMANENT_FACILITY',
      publicToken: qr.publicToken,
      retrievedAt: new Date().toISOString(),
      facility: {
        id: qr.facility.id,
        code: qr.facility.code,
        name: qr.facility.name,
        address: qr.facility.address,
        localOriginUrl: qr.facility.localOriginUrl,
        totalSlots,
        availableSlots,
        occupiedSlots,
        zones: qr.facility.zones.map((z) => ({
          id: z.id,
          code: z.code,
          name: z.name,
          floorLevel: z.floorLevel,
          total: z.slots.length,
          available: z.slots.filter((s) => s.status === 'AVAILABLE').length,
        })),
        rates: qr.facility.rates.map((r) => ({
          vehicleType: r.vehicleType,
          name: r.name,
          currency: r.currency,
          gracePeriodMins: r.gracePeriodMins,
          baseFee: Number(r.baseFee),
          hourlyRate: Number(r.hourlyRate),
          dailyMaxRate: Number(r.dailyMaxRate),
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Permanent Zone QR Resolution (non-PII aggregate status only).
 */
qrRouter.get('/zone/:token', async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const token = paramStr(req, 'token').trim();

    const qr = await prisma.qRIdentifier.findFirst({
      where: { publicToken: token, qrType: 'PERMANENT_ZONE', isActive: true },
      include: {
        facility: { select: { id: true, code: true, name: true } },
        zone: {
          include: {
            slots: { orderBy: { slotNumber: 'asc' } },
          },
        },
      },
    });

    if (!qr || !qr.zone) {
      throw new AppError(404, 'QR_NOT_FOUND', `Invalid or inactive permanent zone QR: ${token}`);
    }

    res.json({
      qrType: 'PERMANENT_ZONE',
      publicToken: qr.publicToken,
      retrievedAt: new Date().toISOString(),
      facility: qr.facility,
      zone: {
        id: qr.zone.id,
        code: qr.zone.code,
        name: qr.zone.name,
        floorLevel: qr.zone.floorLevel,
        totalSlots: qr.zone.slots.length,
        availableSlots: qr.zone.slots.filter((s) => s.status === 'AVAILABLE').length,
        occupiedSlots: qr.zone.slots.filter((s) => s.status === 'OCCUPIED').length,
        slots: qr.zone.slots.map((s) => ({
          id: s.id,
          slotNumber: s.slotNumber,
          vehicleType: s.vehicleType,
          status: s.status,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Vehicle Session QR Resolution.
 * Strictly protected: requires registered device + authenticated user + read/verify permission.
 */
qrRouter.get('/session/:token', requireDevice, requireAuth, async (req: Request, res: Response, next) => {
  try {
    const allowed =
      hasPermission(req.auth!.role, PERMISSIONS.VEHICLE_READ, req.auth!.permissions) ||
      hasPermission(req.auth!.role, PERMISSIONS.SESSION_VERIFY_EXIT, req.auth!.permissions);

    if (!allowed) {
      throw new AppError(403, 'FORBIDDEN', 'You are not authorized to inspect vehicle parking sessions.');
    }

    const prisma = getPrismaClient();
    const token = paramStr(req, 'token').trim();

    const qr = await prisma.qRIdentifier.findFirst({
      where: { publicToken: token, qrType: 'VEHICLE_SESSION', isActive: true },
      include: {
        session: {
          include: {
            vehicle: {
              include: {
                owner: { select: { id: true, fullName: true, phoneLast4: true } },
              },
            },
            slot: { include: { zone: true } },
            payments: true,
          },
        },
      },
    });

    if (!qr || !qr.session) {
      throw new AppError(404, 'SESSION_QR_NOT_FOUND', 'Vehicle session QR code not found or inactive.');
    }

    const s = qr.session;
    const rateSnapshot = s.rateSnapshot as unknown as RateSnapshot;
    const now = new Date();
    const calc =
      s.parkingStatus === 'PARKED'
        ? calculateParkingFee(s.entryTime, now, rateSnapshot)
        : {
            durationMinutes: s.durationMinutes ?? 0,
            calculatedFee: Number(s.finalAmount),
          };

    const payment = s.payments[0];

    res.json({
      qrType: 'VEHICLE_SESSION',
      publicToken: qr.publicToken,
      session: {
        id: s.id,
        sessionCode: s.sessionCode,
        registrationNumber: s.vehicle.registrationNumber,
        vehicleType: s.vehicle.vehicleType,
        brand: s.vehicle.brand,
        model: s.vehicle.model,
        color: s.vehicle.color,
        ownerDisplayName: s.vehicle.owner.fullName,
        ownerPhoneMasked: `******${s.vehicle.owner.phoneLast4}`,
        slotNumber: s.slot.slotNumber,
        zoneName: s.slot.zone.name,
        entryTime: s.entryTime,
        exitTime: s.exitTime,
        durationMinutes: calc.durationMinutes,
        estimatedOrFinalAmount:
          s.parkingStatus === 'PARKED' ? calc.calculatedFee : Number(s.finalAmount),
        amountPaid: payment ? Number(payment.amountPaid) : 0,
        currency: rateSnapshot.currency,
        parkingStatus: s.parkingStatus,
        paymentStatus: s.paymentStatus,
      },
    });
  } catch (err) {
    next(err);
  }
});
