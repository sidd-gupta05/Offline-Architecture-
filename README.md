# Offline-First Smart Parking Management System

Production-oriented, offline-first basement parking management system built with **React + Vite + Tailwind + Dexie.js + Workbox**, **Node.js + Express + Socket.IO + Argon2id**, **PostgreSQL + Prisma**, and **MinIO / S3-compatible local object storage**.

## Quick Start (Local Basement Workstation)

1. Copy `.env.example` to `.env` and populate strong random keys (`JWT_ACCESS_SECRET`, `ENCRYPTION_MASTER_KEY`, `BLIND_INDEX_KEY`), your PostgreSQL `DATABASE_URL`, `SEED_DEFAULT_USER_PASSWORD`, and `SEED_DEVICE_SECRET`.
2. Deploy PostgreSQL migrations (including partial unique indexes) and seed the initial facility (`B1-MAIN`), 24 slots, 6 RBAC roles, and permanent QRs:
   ```powershell
   npm run db:generate
   npm run db:deploy
   npm run db:seed
   ```
3. Start the Local Basement Server and Web PWA:
   ```powershell
   npm run dev:local
   npm run dev:web
   ```
4. (Optional) Start the Central Cloud Sync Server (`CLOUD_SYNC_ENABLED=true`):
   ```powershell
   npm run dev:cloud
   ```

## Documentation

- [Security & Offline TLS Provisioning](./docs/SECURITY_AND_TLS.md)
- [Disaster Recovery & Backups](./docs/DISASTER_RECOVERY.md)
- [Testing Scenarios Matrix](./docs/TESTING_MATRIX.md)
