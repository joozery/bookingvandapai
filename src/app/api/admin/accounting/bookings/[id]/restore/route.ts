import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/adminAuth';
import { recordAudit } from '@/lib/audit';
import { dataStore } from '@/lib/dataStore';
import { paymentDb, type PaymentOrder } from '@/lib/paymentStore';

export const dynamic = 'force-dynamic';

type Seat = { id: string; label: string; type?: string; status?: string; bookingId?: string | null; [key: string]: unknown };
type Van = { id: string; vanNumber?: number; seats?: Seat[] };

function departureAt(trip: { departureDate?: unknown; departureTime?: unknown }) {
  const date = String(trip.departureDate || '').slice(0, 10);
  const time = String(trip.departureTime || '00:00');
  const value = Date.parse(`${date}T${time}:00+07:00`);
  return Number.isFinite(value) ? value : 0;
}

function paymentStatus(totalSatang: number, paidSatang: number): PaymentOrder['status'] {
  return paidSatang >= totalSatang ? 'paid' : paidSatang > 0 ? 'deposit_paid' : 'pending';
}

async function loadRestoreContext(id: string) {
  const { data: booking, error: bookingError } = await dataStore.from('bookings').select('*').eq('id', id).maybeSingle();
  if (bookingError) throw bookingError;
  if (!booking) return { error: 'ไม่พบรายการจอง' as const };

  const { data: matchingTrip, error: matchingTripError } = await dataStore.from('trips').select('*').eq('id', booking.tripId).maybeSingle();
  if (matchingTripError) throw matchingTripError;
  if (!matchingTrip) return { error: 'ไม่พบข้อมูลทริป' as const };

  const db = await paymentDb();
  const order = booking.paymentOrderId
    ? await db.collection<PaymentOrder>('paymentOrders').findOne({ id: String(booking.paymentOrderId) })
    : await db.collection<PaymentOrder>('paymentOrders').findOne({ bookingId: id });
  if (!order) return { error: 'ไม่พบรายการชำระเงินของการจองนี้' as const };

  const { data: vans, error: vansError } = await dataStore.from('vans').select('*').eq('tripId', booking.tripId);
  if (vansError) throw vansError;
  const availableSeats = (vans || []).flatMap((van: Van) => (van.seats || [])
    .filter(seat => ['customer', 'staff'].includes(String(seat.type || 'customer')) && seat.status === 'available')
    .map(seat => ({ vanId: String(van.id), vanNumber: van.vanNumber ?? null, seatId: String(seat.id), seatLabel: String(seat.label || '') })));

  return {
    booking,
    trip: matchingTrip,
    order,
    availableSeats,
    originalSeat: { vanId: String(booking.vanId || ''), seatId: String(booking.seatId || ''), seatLabel: String(booking.seatLabel || '') },
  };
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin(['accounting'], 'view');
  if (admin instanceof Response) return admin;
  try {
    const { id } = await params;
    const context = await loadRestoreContext(id);
    if ('error' in context) return NextResponse.json({ success: false, error: context.error }, { status: 404 });
    const { booking, trip, order, availableSeats, originalSeat } = context;
    if (booking.status !== 'rejected' || booking.cancellationType !== 'no_refund') return NextResponse.json({ success: false, error: 'รายการนี้ไม่ใช่การยกเลิกแบบไม่คืนเงิน' }, { status: 409 });
    if (trip.status !== 'active' || departureAt(trip) <= Date.now()) return NextResponse.json({ success: false, error: 'กู้คืนได้เฉพาะทริปที่ยังเปิดอยู่และยังไม่ออกเดินทาง' }, { status: 409 });
    return NextResponse.json({
      success: true,
      booking: { id: booking.id, fullName: booking.fullName || '', nickname: booking.nickname || '', phone: booking.phone || '', seatLabel: booking.seatLabel || '' },
      trip: { id: trip.id, name: trip.name || '', departureDate: trip.departureDate || '', departureTime: trip.departureTime || '' },
      order: { totalSatang: order.totalSatang || 0, paidSatang: order.paidSatang || 0, balanceSatang: Math.max(0, (order.totalSatang || 0) - (order.paidSatang || 0)) },
      originalSeat,
      availableSeats,
    });
  } catch (error) {
    console.error('[accounting:restore:GET]', error instanceof Error ? error.message : error);
    return NextResponse.json({ success: false, error: 'โหลดข้อมูลกู้คืนการจองไม่สำเร็จ' }, { status: 500 });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin(['accounting'], 'edit');
  if (admin instanceof Response) return admin;
  try {
    const { id } = await params;
    const body = await request.json() as { vanId?: unknown; seatId?: unknown; reason?: unknown };
    const vanId = typeof body.vanId === 'string' ? body.vanId : '';
    const seatId = typeof body.seatId === 'string' ? body.seatId : '';
    if (!vanId || !seatId) return NextResponse.json({ success: false, error: 'กรุณาเลือกที่นั่ง' }, { status: 400 });

    const context = await loadRestoreContext(id);
    if ('error' in context) return NextResponse.json({ success: false, error: context.error }, { status: 404 });
    const { booking, trip, order } = context;
    if (booking.status !== 'rejected' || booking.cancellationType !== 'no_refund') return NextResponse.json({ success: false, error: 'รายการนี้ไม่ใช่การยกเลิกแบบไม่คืนเงิน' }, { status: 409 });
    const departure = departureAt(trip);
    if (trip.status !== 'active' || departure <= Date.now()) return NextResponse.json({ success: false, error: 'กู้คืนได้เฉพาะทริปที่ยังเปิดอยู่และยังไม่ออกเดินทาง' }, { status: 409 });

    const { data: van, error: vanError } = await dataStore.from('vans').select('*').eq('id', vanId).eq('tripId', booking.tripId).maybeSingle();
    if (vanError) throw vanError;
    const seat = (van as Van | null)?.seats?.find(item => item.id === seatId);
    if (!van || !seat || !['customer', 'staff'].includes(String(seat.type || 'customer')) || seat.status !== 'available' || seat.bookingId) {
      return NextResponse.json({ success: false, error: 'ที่นั่งนี้ถูกจองไปแล้ว กรุณาเลือกที่นั่งว่างใหม่' }, { status: 409 });
    }

    const now = Date.now();
    const who = admin.name || admin.username;
    const seats = (van.seats || []).map(item => item.id === seatId ? { ...item, status: 'booked', bookingId: id, passengerName: booking.fullName || booking.nickname || '' } : item);
    const { error: seatUpdateError } = await dataStore.from('vans').update({ seats }).eq('id', vanId);
    if (seatUpdateError) throw seatUpdateError;

    const { error: bookingUpdateError } = await dataStore.from('bookings').update({
      status: 'approved', vanId, seatId, seatLabel: seat.label,
      cancellationType: null, cancelReason: null, cancelledAt: null, cancelledBy: null,
    }).eq('id', id);
    if (bookingUpdateError) throw bookingUpdateError;

    const paidSatang = Math.max(0, Number(order.paidSatang || 0));
    const totalSatang = Math.max(0, Number(order.totalSatang || 0));
    const updatedOrder = await (await paymentDb()).collection<PaymentOrder>('paymentOrders').findOneAndUpdate(
      { id: order.id, autoCancelledAt: { $exists: true } },
      {
        $set: {
          status: paymentStatus(totalSatang, paidSatang), amountSatang: Math.max(0, totalSatang - paidSatang),
          seat: { vanId, seatId, seatLabel: String(seat.label || ''), ...(typeof van.vanNumber === 'number' ? { vanNumber: van.vanNumber } : {}) },
        },
        $unset: { autoCancelledAt: '', autoCancelReason: '', cancellation: '', qrCode: '', verificationReceivers: '', verifyToken: '', verifyUntil: '', bookingClaim: '' },
      },
      { returnDocument: 'after', projection: { _id: 0 } },
    );
    if (!updatedOrder) throw new Error('รายการชำระเงินถูกเปลี่ยนแปลงแล้ว กรุณาโหลดข้อมูลใหม่');

    await recordAudit(admin, {
      action: 'update', resource: 'booking', resourceId: id, request,
      summary: `กู้คืนการจอง ${booking.fullName || booking.nickname || id} · ${trip.name || booking.tripId} · ที่นั่ง ${seat.label}`,
      changes: [
        { field: 'สถานะ', before: 'ยกเลิกไม่คืนเงิน', after: 'อนุมัติ' },
        { field: 'ที่นั่ง', before: booking.seatLabel || '', after: `${van.vanNumber ?? '-'} / ${seat.label}` },
        { field: 'เหตุผล', before: '', after: String(body.reason || 'กู้คืนจากรายการบัญชีรายทริป').slice(0, 300) },
      ],
    });
    return NextResponse.json({ success: true, bookingId: id, vanId, seatId, seatLabel: seat.label, restoredAt: now, restoredBy: who });
  } catch (error) {
    console.error('[accounting:restore:POST]', error instanceof Error ? error.message : error);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : 'กู้คืนการจองไม่สำเร็จ' }, { status: 500 });
  }
}
