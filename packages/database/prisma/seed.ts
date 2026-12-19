import crypto from 'node:crypto';
import path from 'node:path';
import dotenv from 'dotenv';
import { RoleName, VehicleType } from '@prisma/client';
import argon2 from 'argon2';
import { PERMISSIONS, ROLE_NAMES, ROLE_PERMISSIONS_MAP } from '@parking/shared';
import { createPrismaClient } from '../src/index.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });
dotenv.config();

const prisma = createPrismaClient();

async function main(): Promise<void> {
  const rolePasswordEnvMap: Record<RoleName, string> = {
    SUPER_ADMIN: 'SEED_SUPERADMIN_PASSWORD',
    PARKING_MANAGER: 'SEED_MANAGER_PASSWORD',
    PARKING_OPERATOR: 'SEED_OPERATOR_PASSWORD',
    CASHIER: 'SEED_CASHIER_PASSWORD',
    SECURITY_STAFF: 'SEED_SECURITY_PASSWORD',
    AUDITOR: 'SEED_AUDITOR_PASSWORD',
  };

  const rolePasswords = new Map<RoleName, string>();
  const seenPasswords = new Set<string>();

  for (const [role, envKey] of Object.entries(rolePasswordEnvMap) as Array<[RoleName, string]>) {
    const pw = process.env[envKey];
    if (!pw || pw.length < 10 || pw.includes('CHANGE_ME')) {
      throw new Error(
        `${envKey} env var (min 10 chars, non-placeholder) is required for distinct per-role credentials.`
      );
    }
    if (seenPasswords.has(pw)) {
      throw new Error(`Security policy violation: ${envKey} must be unique per user role.`);
    }
    seenPasswords.add(pw);
    rolePasswords.set(role, pw);
  }

  // 1. Permissions
  for (const code of Object.values(PERMISSIONS)) {
    await prisma.permission.upsert({
      where: { code },
      update: {},
      create: { code, description: `Permission ${code}` },
    });
  }

  const allPermissions = await prisma.permission.findMany();
  const permByCode = new Map(allPermissions.map((p) => [p.code, p.id]));

  // 2. Roles + RolePermissions
  const roleMap = new Map<RoleName, string>();
  for (const roleName of ROLE_NAMES) {
    const role = await prisma.role.upsert({
      where: { name: roleName },
      update: {},
      create: {
        name: roleName,
        description: `${roleName} system role`,
      },
    });
    roleMap.set(roleName, role.id);

    const assignedCodes = ROLE_PERMISSIONS_MAP[roleName];
    for (const code of assignedCodes) {
      const permissionId = permByCode.get(code);
      if (!permissionId) continue;
      await prisma.rolePermission.upsert({
        where: {
          roleId_permissionId: {
            roleId: role.id,
            permissionId,
          },
        },
        update: {},
        create: {
          roleId: role.id,
          permissionId,
        },
      });
    }
  }

  // 3. Default Basement Facility & Permanent Facility QR
  const localOriginUrl = process.env.LOCAL_ORIGIN_URL || 'https://park-b1.local';
  const facility = await prisma.parkingFacility.upsert({
    where: { code: 'B1-MAIN' },
    update: { localOriginUrl },
    create: {
      code: 'B1-MAIN',
      name: 'Basement Level 1 - Main Parking',
      address: 'Sub-Basement 1, Central Complex',
      timezone: 'Asia/Kolkata',
      localOriginUrl,
      totalCapacity: 24,
      isActive: true,
    },
  });

  await prisma.qRIdentifier.upsert({
    where: { publicToken: 'FAC-B1-MAIN' },
    update: { isActive: true },
    create: {
      qrType: 'PERMANENT_FACILITY',
      publicToken: 'FAC-B1-MAIN',
      facilityId: facility.id,
      isActive: true,
    },
  });

  // 4. Zones + Permanent Zone QRs + Slots
  const zonesConfig: Array<{
    code: string;
    name: string;
    floorLevel: string;
    qrToken: string;
    slots: Array<{ slotNumber: string; vehicleType: VehicleType }>;
  }> = [
    {
      code: 'ZONE-A',
      name: 'Basement 1 - Zone A (Cars & SUVs)',
      floorLevel: 'B1',
      qrToken: 'ZONE-B1-A',
      slots: [
        ...Array.from({ length: 8 }, (_, idx) => ({
          slotNumber: `B1-A-${String(idx + 1).padStart(3, '0')}`,
          vehicleType: 'CAR' as VehicleType,
        })),
        ...Array.from({ length: 4 }, (_, idx) => ({
          slotNumber: `B1-A-SUV-${String(idx + 1).padStart(2, '0')}`,
          vehicleType: 'SUV' as VehicleType,
        })),
      ],
    },
    {
      code: 'ZONE-B',
      name: 'Basement 1 - Zone B (Bikes & Commercial)',
      floorLevel: 'B1',
      qrToken: 'ZONE-B1-B',
      slots: [
        ...Array.from({ length: 8 }, (_, idx) => ({
          slotNumber: `B1-B-BK-${String(idx + 1).padStart(2, '0')}`,
          vehicleType: 'BIKE' as VehicleType,
        })),
        ...Array.from({ length: 4 }, (_, idx) => ({
          slotNumber: `B1-B-CM-${String(idx + 1).padStart(2, '0')}`,
          vehicleType: 'COMMERCIAL' as VehicleType,
        })),
      ],
    },
  ];

  for (const zc of zonesConfig) {
    const zone = await prisma.parkingZone.upsert({
      where: {
        facilityId_code: {
          facilityId: facility.id,
          code: zc.code,
        },
      },
      update: { capacity: zc.slots.length },
      create: {
        facilityId: facility.id,
        code: zc.code,
        name: zc.name,
        floorLevel: zc.floorLevel,
        capacity: zc.slots.length,
      },
    });

    await prisma.qRIdentifier.upsert({
      where: { publicToken: zc.qrToken },
      update: { isActive: true },
      create: {
        qrType: 'PERMANENT_ZONE',
        publicToken: zc.qrToken,
        facilityId: facility.id,
        zoneId: zone.id,
        isActive: true,
      },
    });

    for (const sl of zc.slots) {
      await prisma.parkingSlot.upsert({
        where: {
          zoneId_slotNumber: {
            zoneId: zone.id,
            slotNumber: sl.slotNumber,
          },
        },
        update: {},
        create: {
          zoneId: zone.id,
          slotNumber: sl.slotNumber,
          vehicleType: sl.vehicleType,
          status: 'AVAILABLE',
        },
      });
    }
  }

  // 5. Default Pricing Rates
  const rates: Array<{
    vehicleType: VehicleType;
    name: string;
    baseFee: number;
    hourlyRate: number;
    dailyMaxRate: number;
  }> = [
    { vehicleType: 'BIKE', name: 'Two-Wheeler Standard', baseFee: 20, hourlyRate: 15, dailyMaxRate: 120 },
    { vehicleType: 'CAR', name: 'Car Standard', baseFee: 50, hourlyRate: 30, dailyMaxRate: 300 },
    { vehicleType: 'SUV', name: 'SUV Standard', baseFee: 70, hourlyRate: 40, dailyMaxRate: 400 },
    { vehicleType: 'COMMERCIAL', name: 'Commercial Standard', baseFee: 100, hourlyRate: 60, dailyMaxRate: 600 },
  ];

  for (const r of rates) {
    const existing = await prisma.parkingRate.findFirst({
      where: { facilityId: facility.id, vehicleType: r.vehicleType, isActive: true },
    });
    if (!existing) {
      await prisma.parkingRate.create({
        data: {
          facilityId: facility.id,
          vehicleType: r.vehicleType,
          name: r.name,
          currency: 'INR',
          gracePeriodMins: 15,
          baseFee: r.baseFee,
          hourlyRate: r.hourlyRate,
          dailyMaxRate: r.dailyMaxRate,
          isActive: true,
        },
      });
    }
  }

  // 6. Seed Default Users with distinct Argon2id-hashed passwords
  const seedUsers: Array<{ username: string; fullName: string; role: RoleName }> = [
    { username: 'superadmin', fullName: 'Facility Super Admin', role: 'SUPER_ADMIN' },
    { username: 'manager', fullName: 'Basement Parking Manager', role: 'PARKING_MANAGER' },
    { username: 'operator', fullName: 'Gate Parking Operator', role: 'PARKING_OPERATOR' },
    { username: 'cashier', fullName: 'Booth Cashier', role: 'CASHIER' },
    { username: 'security', fullName: 'Basement Security Officer', role: 'SECURITY_STAFF' },
    { username: 'auditor', fullName: 'Compliance Auditor', role: 'AUDITOR' },
  ];

  for (const u of seedUsers) {
    const roleId = roleMap.get(u.role)!;
    const rawPassword = rolePasswords.get(u.role)!;
    const passwordHash = await argon2.hash(rawPassword, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });
    await prisma.user.upsert({
      where: { username: u.username },
      update: {
        passwordHash,
        roleId,
        facilityId: u.role === 'SUPER_ADMIN' ? null : facility.id,
        isActive: true,
      },
      create: {
        username: u.username,
        fullName: u.fullName,
        passwordHash,
        roleId,
        facilityId: u.role === 'SUPER_ADMIN' ? null : facility.id,
        isActive: true,
      },
    });
  }

  // 7. Seed initial authorized Gate Workstation device if SEED_DEVICE_SECRET is provided
  const seedDeviceCode = process.env.SEED_DEVICE_CODE || 'GATE-PC-01';
  const seedDeviceSecret = process.env.SEED_DEVICE_SECRET;
  if (seedDeviceSecret && seedDeviceSecret.length >= 16) {
    const secretHash = crypto.createHash('sha256').update(seedDeviceSecret).digest('hex');
    await prisma.device.upsert({
      where: { deviceCode: seedDeviceCode },
      update: { status: 'ACTIVE', publicKeyOrHash: secretHash },
      create: {
        facilityId: facility.id,
        deviceCode: seedDeviceCode,
        name: 'Primary Gate Workstation',
        deviceType: 'WORKSTATION',
        publicKeyOrHash: secretHash,
        status: 'ACTIVE',
      },
    });
  }

  console.log('Seed completed successfully for facility B1-MAIN (24 slots, 6 roles/users).');
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
