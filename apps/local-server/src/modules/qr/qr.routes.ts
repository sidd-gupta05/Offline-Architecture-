import { Router, type Request, type Response } from 'express';
import { getPrismaClient } from '@parking/database';
import {
  calculateParkingFee,
  PERMISSIONS,
  hasPermission,
  type RateSnapshot,
  type RoleName,
} from '@parking/shared';
import { requireAuth, requireDevice, verifyAccessToken } from '../../middleware/auth.js';
import { hashSha256, timingSafeEqualHex } from '../../security/crypto.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';

export const qrRouter = Router();

function parseMonthsParam(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 12;
  return Math.min(12, Math.max(1, Math.floor(num)));
}

function getCutoffDate(months: number): Date {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  return d;
}

/**
 * Optional authentication helper for permanent facility/zone QRs:
 * If a valid registered device + Bearer JWT with vehicle read permission is presented,
 * historical vehicle sessions are included; otherwise only non-PII aggregate stats are returned.
 */
async function canIncludeProtectedHistory(req: Request): Promise<boolean> {
  try {
    const deviceCode = req.header('x-device-code')?.trim();
    const deviceSecret = req.header('x-device-secret')?.trim();
    const authHeader = req.header('authorization');
    if (!deviceCode || !deviceSecret || !authHeader?.startsWith('Bearer ')) {
      return false;
    }

    const claims = verifyAccessToken(authHeader.slice('Bearer '.length).trim());
    const prisma = getPrismaClient();
    const device = await prisma.device.findUnique({ where: { deviceCode } });
    if (!device || device.status !== 'ACTIVE' || device.id !== claims.deviceId) {
      return false;
    }
    if (!timingSafeEqualHex(hashSha256(deviceSecret), device.publicKeyOrHash)) {
      return false;
    }

    return (
      hasPermission(claims.role as RoleName, PERMISSIONS.VEHICLE_READ, claims.permissions) ||
      hasPermission(claims.role as RoleName, PERMISSIONS.SESSION_VERIFY_EXIT, claims.permissions)
    );
  } catch {
    return false;
  }
}

/**
 * Permanent Facility QR Resolution (non-PII aggregate status + optional auth-gated up-to-1-year history).
 */
qrRouter.get('/facility/:token', async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const token = paramStr(req, 'token').trim();
    const months = parseMonthsParam(req.query.months);
    const cutoff = getCutoffDate(months);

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

    const includeHistory = await canIncludeProtectedHistory(req);
    const historicalSessions = includeHistory
      ? await prisma.parkingSession.findMany({
          where: {
            facilityId: qr.facility.id,
            deletedAt: null,
            entryTime: { gte: cutoff },
          },
          orderBy: { entryTime: 'desc' },
          take: 300,
          include: {
            vehicle: {
              include: {
                owner: { select: { fullName: true, phoneLast4: true } },
              },
            },
            slot: { select: { slotNumber: true } },
          },
        })
      : [];

    res.json({
      qrType: 'PERMANENT_FACILITY',
      publicToken: qr.publicToken,
      retrievedAt: new Date().toISOString(),
      monthsWindow: months,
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
      pastSessions: historicalSessions.map((s) => ({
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
        entryTime: s.entryTime,
        exitTime: s.exitTime,
        durationMinutes: s.durationMinutes ?? 0,
        finalAmount: Number(s.finalAmount),
        parkingStatus: s.parkingStatus,
        paymentStatus: s.paymentStatus,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Permanent Zone QR Resolution (non-PII aggregate status + optional auth-gated up-to-1-year zone history).
 */
qrRouter.get('/zone/:token', async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const token = paramStr(req, 'token').trim();
    const months = parseMonthsParam(req.query.months);
    const cutoff = getCutoffDate(months);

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

    const includeHistory = await canIncludeProtectedHistory(req);
    const zoneSlotIds = qr.zone.slots.map((s) => s.id);
    const historicalSessions =
      includeHistory && zoneSlotIds.length > 0
        ? await prisma.parkingSession.findMany({
            where: {
              slotId: { in: zoneSlotIds },
              deletedAt: null,
              entryTime: { gte: cutoff },
            },
            orderBy: { entryTime: 'desc' },
            take: 300,
            include: {
              vehicle: {
                include: {
                  owner: { select: { fullName: true, phoneLast4: true } },
                },
              },
              slot: { select: { slotNumber: true } },
            },
          })
        : [];

    res.json({
      qrType: 'PERMANENT_ZONE',
      publicToken: qr.publicToken,
      retrievedAt: new Date().toISOString(),
      monthsWindow: months,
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
      pastSessions: historicalSessions.map((s) => ({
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
        entryTime: s.entryTime,
        exitTime: s.exitTime,
        durationMinutes: s.durationMinutes ?? 0,
        finalAmount: Number(s.finalAmount),
        parkingStatus: s.parkingStatus,
        paymentStatus: s.paymentStatus,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Vehicle Session QR Resolution.
 * Strictly protected: requires registered device + authenticated user + read/verify permission.
 * Returns current session, full vehicle details, and past parking history up to 12 months (1 year).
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
    const months = parseMonthsParam(req.query.months);
    const cutoff = getCutoffDate(months);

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

    // Fetch past car visits for this vehicle within the requested months window (up to 1 year)
    const pastVehicleSessions = await prisma.parkingSession.findMany({
      where: {
        vehicleId: s.vehicleId,
        deletedAt: null,
        entryTime: { gte: cutoff },
      },
      orderBy: { entryTime: 'desc' },
      take: 200,
      include: {
        slot: { select: { slotNumber: true } },
        payments: { select: { amountPaid: true, amountDue: true, paymentStatus: true } },
      },
    });

    const totalPaidInRange = pastVehicleSessions.reduce(
      (sum, ps) => sum + Number(ps.payments[0]?.amountPaid ?? 0),
      0
    );

    res.json({
      qrType: 'VEHICLE_SESSION',
      publicToken: qr.publicToken,
      monthsWindow: months,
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
      historySummary: {
        monthsWindow: months,
        totalVisits: pastVehicleSessions.length,
        totalPaid: Number(totalPaidInRange.toFixed(2)),
      },
      pastSessions: pastVehicleSessions.map((ps) => ({
        id: ps.id,
        sessionCode: ps.sessionCode,
        registrationNumber: s.vehicle.registrationNumber,
        vehicleType: s.vehicle.vehicleType,
        brand: s.vehicle.brand,
        model: s.vehicle.model,
        color: s.vehicle.color,
        slotNumber: ps.slot.slotNumber,
        entryTime: ps.entryTime,
        exitTime: ps.exitTime,
        durationMinutes: ps.durationMinutes ?? 0,
        finalAmount: Number(ps.finalAmount),
        amountPaid: Number(ps.payments[0]?.amountPaid ?? 0),
        parkingStatus: ps.parkingStatus,
        paymentStatus: ps.paymentStatus,
      })),
    });
  } catch (err) {
    next(err);
  }
});
