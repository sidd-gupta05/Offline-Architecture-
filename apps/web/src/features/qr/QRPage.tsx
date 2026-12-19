import React, { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useParams } from 'react-router-dom';
import { Html5Qrcode } from 'html5-qrcode';
import { Camera, CameraOff, Search, Printer, QrCode, AlertTriangle } from 'lucide-react';
import { buildPermanentQRUrl, calculateParkingFee, parseQRInput } from '@parking/shared';
import { db } from '../../db/dexie';
import { apiFetch, apiUrl } from '../../api/client';
import { Badge, Button, Card, CardContent, CardHeader, Input } from '../../components/ui';
import { QRImage } from '../../components/QRDisplay';

interface ResolvedQRResult {
  source: 'LOCAL_SERVER' | 'OFFLINE_INDEXEDDB';
  kind: 'PERMANENT_FACILITY' | 'PERMANENT_ZONE' | 'VEHICLE_SESSION';
  data: Record<string, unknown>;
}

export function QRPage() {
  const params = useParams<{ kind?: string; token?: string }>();
  const [manualInput, setManualInput] = useState('');
  const [scanning, setScanning] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [resolved, setResolved] = useState<ResolvedQRResult | null>(null);
  const scannerRef = useRef<Html5Qrcode | null>(null);

  const facility = useLiveQuery(() => db.facilities.toCollection().first(), []);
  const zones = useLiveQuery(() => db.zones.toArray(), [], []);

  async function resolveToken(raw: string) {
    setLookupError(null);
    setResolved(null);
    const parsed = parseQRInput(raw);
    if (!parsed) {
      setLookupError('Invalid QR code or reference format.');
      return;
    }

    if (parsed.kind === 'PERMANENT_FACILITY') {
      try {
        const res = await fetch(apiUrl(`/api/v1/qr/facility/${encodeURIComponent(parsed.publicToken)}`));
        if (res.ok) {
          const json = (await res.json()) as Record<string, unknown>;
          setResolved({ source: 'LOCAL_SERVER', kind: 'PERMANENT_FACILITY', data: json });
          return;
        }
      } catch {
        // Fallback to local IndexedDB cache when disconnected
      }
      const fac = await db.facilities.where('qrPublicToken').equals(parsed.publicToken).first();
      if (!fac) {
        setLookupError(`Permanent facility QR "${parsed.publicToken}" not found locally.`);
        return;
      }
      const allSlots = await db.slots.toArray();
      const allRates = await db.rates.toArray();
      setResolved({
        source: 'OFFLINE_INDEXEDDB',
        kind: 'PERMANENT_FACILITY',
        data: {
          retrievedAt: new Date().toISOString(),
          facility: {
            ...fac,
            totalSlots: allSlots.length,
            availableSlots: allSlots.filter((s) => s.status === 'AVAILABLE').length,
            occupiedSlots: allSlots.filter((s) => s.status === 'OCCUPIED').length,
            rates: allRates,
          },
        },
      });
      return;
    }

    if (parsed.kind === 'PERMANENT_ZONE') {
      try {
        const res = await fetch(apiUrl(`/api/v1/qr/zone/${encodeURIComponent(parsed.publicToken)}`));
        if (res.ok) {
          const json = (await res.json()) as Record<string, unknown>;
          setResolved({ source: 'LOCAL_SERVER', kind: 'PERMANENT_ZONE', data: json });
          return;
        }
      } catch {
        // Fallback to IndexedDB
      }
      const zone = await db.zones.where('qrPublicToken').equals(parsed.publicToken).first();
      if (!zone) {
        setLookupError(`Permanent zone QR "${parsed.publicToken}" not found locally.`);
        return;
      }
      const zoneSlots = await db.slots.where('zoneId').equals(zone.id).toArray();
      setResolved({
        source: 'OFFLINE_INDEXEDDB',
        kind: 'PERMANENT_ZONE',
        data: {
          retrievedAt: new Date().toISOString(),
          zone: {
            ...zone,
            totalSlots: zoneSlots.length,
            availableSlots: zoneSlots.filter((s) => s.status === 'AVAILABLE').length,
            occupiedSlots: zoneSlots.filter((s) => s.status === 'OCCUPIED').length,
          },
        },
      });
      return;
    }

    // VEHICLE_SESSION QR (Protected)
    try {
      const json = await apiFetch<Record<string, unknown>>(
        `/api/v1/qr/session/${encodeURIComponent(parsed.publicToken)}`
      );
      setResolved({ source: 'LOCAL_SERVER', kind: 'VEHICLE_SESSION', data: json });
      return;
    } catch {
      // Check local IndexedDB session cache when device is disconnected from local LAN
      const session = await db.parkingSessions
        .where('qrPublicToken')
        .equals(parsed.publicToken)
        .first();
      if (!session) {
        setLookupError(
          'Vehicle session QR not found in local device cache and local server is unreachable (or unauthorized).'
        );
        return;
      }
      const payment = await db.payments.where('sessionId').equals(session.id).first();
      const est =
        session.parkingStatus === 'PARKED'
          ? calculateParkingFee(session.entryTime, new Date(), session.rateSnapshot)
          : { durationMinutes: session.durationMinutes ?? 0, calculatedFee: session.finalAmount };

      setResolved({
        source: 'OFFLINE_INDEXEDDB',
        kind: 'VEHICLE_SESSION',
        data: {
          session: {
            id: session.id,
            sessionCode: session.sessionCode,
            registrationNumber: session.registrationNumber,
            vehicleType: session.vehicleType,
            slotNumber: session.slotNumber,
            entryTime: session.entryTime,
            exitTime: session.exitTime,
            durationMinutes: est.durationMinutes,
            estimatedOrFinalAmount:
              session.parkingStatus === 'PARKED' ? est.calculatedFee : session.finalAmount,
            amountPaid: payment?.amountPaid ?? 0,
            currency: session.rateSnapshot.currency,
            parkingStatus: session.parkingStatus,
            paymentStatus: session.paymentStatus,
          },
        },
      });
    }
  }

  // Handle deep links /q/fac/:token, /q/zone/:token, /q/ses/:token
  useEffect(() => {
    if (!params.kind || !params.token) return;
    const prefix = params.kind === 'fac' ? '/q/fac/' : params.kind === 'zone' ? '/q/zone/' : '/q/ses/';
    void resolveToken(`${window.location.origin}${prefix}${params.token}`);
  }, [params.kind, params.token]);

  async function startCamera() {
    setCameraError(null);
    try {
      const scanner = new Html5Qrcode('qr-reader-region');
      scannerRef.current = scanner;
      setScanning(true);
      await scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        (decodedText) => {
          void stopCamera();
          setManualInput(decodedText);
          void resolveToken(decodedText);
        },
        () => {
          // ignore per-frame scan misses
        }
      );
    } catch (err) {
      setScanning(false);
      setCameraError(
        err instanceof Error
          ? `Camera unavailable (${err.message}). Use manual QR/reference lookup below.`
          : 'Camera permission denied or unavailable.'
      );
    }
  }

  async function stopCamera() {
    if (scannerRef.current) {
      try {
        await scannerRef.current.stop();
        scannerRef.current.clear();
      } catch {
        // ignore
      }
      scannerRef.current = null;
    }
    setScanning(false);
  }

  useEffect(() => {
    return () => {
      void stopCamera();
    };
  }, []);

  const originUrl = facility?.localOriginUrl || window.location.origin;

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold text-slate-900">QR Code Scanner & Permanent Signage</h2>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Scanner & Manual Fallback */}
        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <QrCode className="h-4 w-4 text-teal-700" /> Scan Facility or Vehicle Session QR
            </h3>
            <p className="text-xs text-slate-500">
              Works offline via IndexedDB cache or over basement Wi-Fi LAN
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex gap-2">
              {!scanning ? (
                <Button type="button" onClick={() => void startCamera()}>
                  <Camera className="h-4 w-4" /> Start Camera Scanner
                </Button>
              ) : (
                <Button type="button" variant="danger" onClick={() => void stopCamera()}>
                  <CameraOff className="h-4 w-4" /> Stop Camera
                </Button>
              )}
            </div>

            {cameraError && (
              <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {cameraError}
              </div>
            )}

            <div id="qr-reader-region" className="overflow-hidden rounded-lg border border-slate-200" />

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void resolveToken(manualInput);
              }}
              className="flex gap-2"
            >
              <Input
                value={manualInput}
                onChange={(e) => setManualInput(e.target.value)}
                placeholder="Paste QR URL or enter token (e.g. FAC-B1-MAIN or session token)"
              />
              <Button type="submit" variant="secondary">
                <Search className="h-4 w-4" /> Lookup
              </Button>
            </form>

            {lookupError && (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                {lookupError}
              </div>
            )}

            {resolved && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs space-y-3">
                <div className="flex items-center justify-between">
                  <Badge tone="info">
                    {resolved.kind === 'PERMANENT_FACILITY'
                      ? 'Parking Facility'
                      : resolved.kind === 'PERMANENT_ZONE'
                        ? 'Parking Zone'
                        : 'Vehicle Session'}
                  </Badge>
                  <Badge tone={resolved.source === 'LOCAL_SERVER' ? 'success' : 'warning'}>
                    {resolved.source === 'LOCAL_SERVER' ? 'Live Local Server' : 'Offline Device Cache'}
                  </Badge>
                </div>

                {resolved.kind === 'PERMANENT_FACILITY' && (() => {
                  const fac = resolved.data.facility as Record<string, any> | undefined;
                  if (!fac) return null;
                  return (
                    <div className="space-y-2 rounded-lg bg-white p-3 border border-slate-200">
                      <p className="text-sm font-bold text-slate-900">{fac.name}</p>
                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="rounded bg-slate-50 p-2">
                          <div className="text-slate-500">Total</div>
                          <div className="text-base font-bold text-slate-900">{fac.totalSlots ?? 0}</div>
                        </div>
                        <div className="rounded bg-emerald-50 p-2">
                          <div className="text-emerald-700">Available</div>
                          <div className="text-base font-bold text-emerald-700">{fac.availableSlots ?? 0}</div>
                        </div>
                        <div className="rounded bg-red-50 p-2">
                          <div className="text-red-700">Occupied</div>
                          <div className="text-base font-bold text-red-700">{fac.occupiedSlots ?? 0}</div>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {resolved.kind === 'PERMANENT_ZONE' && (() => {
                  const zone = resolved.data.zone as Record<string, any> | undefined;
                  if (!zone) return null;
                  return (
                    <div className="space-y-2 rounded-lg bg-white p-3 border border-slate-200">
                      <p className="text-sm font-bold text-slate-900">{zone.name}</p>
                      <p className="text-slate-600">
                        Floor {zone.floorLevel} · {zone.availableSlots ?? 0} of {zone.totalSlots ?? 0} slots available
                      </p>
                    </div>
                  );
                })()}

                {resolved.kind === 'VEHICLE_SESSION' && (() => {
                  const s = resolved.data.session as Record<string, any> | undefined;
                  if (!s) return null;
                  return (
                    <div className="space-y-1.5 rounded-lg bg-white p-3 border border-slate-200">
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-sm font-bold text-slate-900">{s.registrationNumber}</span>
                        <Badge tone={s.parkingStatus === 'PARKED' ? 'info' : 'neutral'}>{s.parkingStatus}</Badge>
                      </div>
                      <div className="grid grid-cols-2 gap-1 text-slate-600 pt-1">
                        <span>Ticket: <strong className="text-slate-900">{s.sessionCode}</strong></span>
                        <span>Type: <strong className="text-slate-900">{s.vehicleType}</strong></span>
                        <span>Slot: <strong className="text-slate-900">{s.slotNumber}</strong></span>
                        <span>Duration: <strong className="text-slate-900">{s.durationMinutes ?? 0} mins</strong></span>
                        <span>Amount: <strong className="text-slate-900">₹{Number(s.estimatedOrFinalAmount ?? 0).toFixed(2)}</strong></span>
                        <span>Payment: <strong className="text-slate-900">{s.paymentStatus}</strong></span>
                      </div>
                      <div className="text-[11px] text-slate-500 pt-1">
                        Entry: {s.entryTime ? new Date(s.entryTime).toLocaleString() : '—'}
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Permanent Non-PII Facility & Zone Signage */}
        <Card>
          <CardHeader className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-slate-800">Permanent Facility & Zone QR Codes</h3>
              <p className="text-xs text-slate-500">
                Fixed non-PII identifiers — never need regeneration when records change
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => window.print()}>
              <Printer className="h-3.5 w-3.5" /> Print Signage
            </Button>
          </CardHeader>
          <CardContent className="space-y-4">
            {facility && (
              <div className="flex items-center gap-4 rounded-lg border border-slate-200 p-3">
                <QRImage
                  value={buildPermanentQRUrl(originUrl, 'PERMANENT_FACILITY', facility.qrPublicToken)}
                  size={120}
                  alt="Permanent Facility QR"
                />
                <div className="text-xs">
                  <Badge tone="info">FACILITY QR</Badge>
                  <p className="mt-1 font-bold text-slate-900">{facility.name}</p>
                  <p className="font-mono text-[11px] text-slate-500">{facility.qrPublicToken}</p>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="mt-1 px-0 text-teal-700"
                    onClick={() => void resolveToken(facility.qrPublicToken)}
                  >
                    Test Facility QR Lookup →
                  </Button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {zones.map((z) => {
                if (!z.qrPublicToken) return null;
                return (
                  <div key={z.id} className="flex flex-col items-center rounded-lg border border-slate-200 p-3 text-center text-xs">
                    <QRImage
                      value={buildPermanentQRUrl(originUrl, 'PERMANENT_ZONE', z.qrPublicToken)}
                      size={110}
                      alt={`Zone ${z.code} QR`}
                    />
                    <p className="mt-2 font-semibold text-slate-800">{z.name}</p>
                    <p className="font-mono text-[11px] text-slate-500">{z.qrPublicToken}</p>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
