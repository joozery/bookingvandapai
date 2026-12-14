import { randomUUID } from 'node:crypto';
import { dataStore } from './dataStore';
import { paymentDb, type PaymentOrder } from './paymentStore';
import { toSatang } from './paymentRules';

export type LegacyPaymentMethod = 'bank_transfer' | 'cash' | 'other';

export type LegacyPayment = {
  id: string;
  bookingId: string;
  tripId: string;
  userId: string;
  amountSatang: number;
  paidAt: number;
  method: LegacyPaymentMethod;
  note?: string;
  receiptKey?: string;
  receiptContentType?: string;
  createdAt: number;
  createdBy: string;
};

export type PaymentHistoryItem = Pick<LegacyPayment, 'id' | 'amountSatang' | 'paidAt' | 'method' | 'note' | 'receiptKey'> & {
  source?: 'manual' | 'system';
  transRef?: string;
  recordedAt?: number;
  payerName?: string;
  payerBank?: string;
  registrantName?: string;
  seatLabel?: string;
  reviewRequired?: boolean;
};

export type LegacyBookingCandidate = {
  bookingId: string;
  tripId: string;
  tripName: string;
  departureDate: string;
  fullName: string;
  nickname: string;
  phone: string;
  lineUserId: string;
  lineUserName: string;
  seatLabel: string;
  seatType: 'driver' | 'staff' | 'customer' | 'unknown';
  vanNumber: number | null;
  totalSatang: number;
  manualPaidSatang: number;
  systemPaidSatang: number;
  balanceSatang: number;
  overpaidSatang: number;
  balanceDueAt?: number;
  adjustments: NonNullable<PaymentOrder['adjustments']>;
  paymentOrderId?: string;
  paymentExempt?: boolean;
  payments: PaymentHistoryItem[];
};

let indexes: Promise<unknown> | undefined;

async function ensureIndexes() {
  indexes ??= (async () => {
    const db = await paymentDb();
    await Promise.all([
      db.collection<LegacyPayment>('legacyPayments').createIndex({ id: 1 }, { unique: true }),
      db.collection<LegacyPayment>('legacyPayments').createIndex({ bookingId: 1, paidAt: 1 }),
      db.collection<LegacyPayment>('legacyPayments').createIndex({ tripId: 1, userId: 1 }),
    ]);
  })().catch(error => { indexes = undefined; throw error; });
  await indexes;
}

function safeNumber(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

function statusFor(totalSatang: number, paidSatang: number): PaymentOrder['status'] {
  return paidSatang >= totalSatang ? 'paid' : paidSatang > 0 ? 'deposit_paid' : 'pending';
}

export async function loadLegacyPayments(bookingIds: string[]) {
  if (!bookingIds.length) return [] as LegacyPayment[];
  await ensureIndexes();
  return (await (await paymentDb()).collection<LegacyPayment>('legacyPayments').find({ bookingId: { $in: bookingIds } }, { projection: { _id: 0 } }).sort({ paidAt: 1 }).toArray());
}

export async function setLegacyBookingPaymentExempt(bookingId: string, exempt: boolean) {
  const { error } = await dataStore.from('bookings').update({ paymentExempt: exempt }).eq('id', bookingId);
  if (error) throw new Error(error.message);
}

export async function adjustLegacyBookingBalanceDue(bookingId: string, dueDate: unknown) {
  const date = typeof dueDate === 'string' ? dueDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('กรุณาระบุวันครบกำหนดให้ถูกต้อง');
  const dueAt = Date.parse(`${date}T23:59:59.999+07:00`);
  if (!Number.isFinite(dueAt)) throw new Error('วันครบกำหนดไม่ถูกต้อง');
  const { data: booking, error: bookingError } = await dataStore.from('bookings').select('id, tripId').eq('id', bookingId).single();
  if (bookingError || !booking) throw new Error('ไม่พบรายการจอง');
  const trip = await (await paymentDb()).collection('trips').findOne({ id: String(booking.tripId) }, { projection: { _id: 0, departureDate: 1, departureTime: 1 } });
  const departureAt = trip?.departureDate && trip?.departureTime
    ? Date.parse(`${String(trip.departureDate).slice(0, 10)}T${String(trip.departureTime)}:00+07:00`)
    : NaN;
  if (!Number.isFinite(departureAt) || dueAt >= departureAt) throw new Error('วันครบกำหนดต้องอยู่ก่อนวันเดินทาง');
  const { error } = await dataStore.from('bookings').update({ balanceDueAt: dueAt }).eq('id', bookingId);
  if (error) throw new Error(error.message);
  return dueAt;
}

export async function adjustLegacyBookingTotal(bookingId: string, totalBaht: unknown) {
  const totalSatang = toSatang(totalBaht);
  const { data: booking, error: bookingError } = await dataStore.from('bookings').select('id').eq('id', bookingId).single();
  if (bookingError || !booking) throw new Error('ไม่พบรายการจอง');
  const paidSatang = (await (await paymentDb()).collection<LegacyPayment>('legacyPayments').find({ bookingId }, { projection: { _id: 0, amountSatang: 1 } }).toArray()).reduce((sum, payment) => sum + safeNumber(payment.amountSatang), 0);
  if (totalSatang < paidSatang) throw new Error(`ยอดใหม่ต้องไม่น้อยกว่ายอดที่ชำระแล้ว ฿${(paidSatang / 100).toLocaleString('th-TH')}`);
  const { error } = await dataStore.from('bookings').update({ paymentTotalSatang: totalSatang }).eq('id', bookingId);
  if (error) throw new Error(error.message);
  return { totalSatang, paidSatang };
}

export async function listLegacyBookingCandidates(options: { q?: string; tripId?: string; bookingId?: string; tripStatus?: 'active' | 'completed' | 'all'; page?: number; pageSize?: number } = {}) {
  await ensureIndexes();
  const db = await paymentDb();
  const page = Math.max(1, Math.floor(options.page || 1));
  const pageSize = Math.min(50, Math.max(1, Math.floor(options.pageSize || 20)));
  const tripStatus = options.tripStatus || 'active';
  const tripFilter = tripStatus === 'all' ? { status: { $in: ['active', 'completed'] }, cost: { $gt: 0 } } : { status: tripStatus, cost: { $gt: 0 } };
  const availableTrips = await db.collection('trips').find(tripFilter, { projection: { _id: 0, id: 1, name: 1, cost: 1, departureDate: 1, departureTime: 1 } }).toArray();
  const tripMap = new Map(availableTrips.map(trip => [String(trip.id), trip]));
  const tripIds = availableTrips.map(trip => String(trip.id)).filter(id => !options.tripId || options.tripId === 'all' || id === options.tripId);
  if (!tripIds.length) return { rows: [] as LegacyBookingCandidate[], total: 0, page, pageSize, pageCount: 1 };
  const filter: Record<string, unknown> = { tripId: { $in: tripIds }, status: { $in: ['approved', 'pending', 'cancel_pending'] } };
  if (options.bookingId?.trim()) filter.id = options.bookingId.trim();
  const q = options.q?.trim();
  if (q && !filter.id) {
    const pattern = { $regex: q.slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    filter.$or = [{ fullName: pattern }, { nickname: pattern }, { phone: pattern }, { lineUserName: pattern }];
  }
  const bookingsCollection = db.collection('bookings');
  const [bookings, total] = await Promise.all([
    bookingsCollection.find(filter, { projection: { _id: 0, id: 1, tripId: 1, vanId: 1, seatLabel: 1, fullName: 1, nickname: 1, phone: 1, lineUserId: 1, lineUserName: 1, paymentOrderId: 1, paymentExempt: 1, balanceDueAt: 1, paymentTotalSatang: 1 } }).sort({ createdAt: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray(),
    bookingsCollection.countDocuments(filter),
  ]);
  const bookingIds = bookings.map(booking => String(booking.id));
  const orderIds = bookings.map(booking => booking.paymentOrderId).filter(Boolean);
  const [legacy, orders, vans] = await Promise.all([
    loadLegacyPayments(bookingIds),
    orderIds.length ? db.collection<PaymentOrder>('paymentOrders').find({ id: { $in: orderIds } }, { projection: { _id: 0, id: 1, totalSatang: 1, paidSatang: 1, balanceDueAt: 1, adjustments: 1 } }).toArray() : [],
    db.collection('vans').find({ id: { $in: bookings.map(booking => booking.vanId).filter(Boolean) } }, { projection: { _id: 0, id: 1, vanNumber: 1, seats: 1 } }).toArray(),
  ]);
  const receiptOrderIds = orders.map(order => String(order.id));
  const receipts = receiptOrderIds.length
    ? await db.collection('paymentReceipts').find({ orderId: { $in: receiptOrderIds } }, { projection: { _id: 0, id: 1, orderId: 1, transRef: 1, amountSatang: 1, paidAt: 1, recordedAt: 1, slipKey: 1, reviewRequired: 1, payerName: 1, payerBank: 1, registrantName: 1, seatLabel: 1 } }).sort({ paidAt: 1, recordedAt: 1 }).toArray()
    : [];
  const legacyByBooking = new Map<string, LegacyPayment[]>();
  for (const payment of legacy) legacyByBooking.set(payment.bookingId, [...(legacyByBooking.get(payment.bookingId) || []), payment]);
  const receiptsByOrder = new Map<string, typeof receipts>();
  for (const receipt of receipts) receiptsByOrder.set(String(receipt.orderId), [...(receiptsByOrder.get(String(receipt.orderId)) || []), receipt]);
  const orderById = new Map<string, { id: string; totalSatang?: number; paidSatang?: number; balanceDueAt?: number; adjustments?: NonNullable<PaymentOrder['adjustments']> }>(orders.map(order => [String(order.id), order] as [string, { id: string; totalSatang?: number; paidSatang?: number; balanceDueAt?: number; adjustments?: NonNullable<PaymentOrder['adjustments']> }]));
  const vanById = new Map<string, { vanNumber?: number; seats?: { id?: string; type?: string }[] }>();
  for (const van of vans) vanById.set(String(van.id), van as { vanNumber?: number; seats?: { id?: string; type?: string }[] });
  const rows = bookings.map(booking => {
    const trip = tripMap.get(String(booking.tripId));
    const van = vanById.get(String(booking.vanId));
    const seatType = (van?.seats?.find(seat => seat.id === booking.seatId)?.type || 'unknown') as LegacyBookingCandidate['seatType'];
    const paymentExempt = booking.paymentExempt === true || seatType === 'staff' || seatType === 'driver';
    const order = orderById.get(String(booking.paymentOrderId || ''));
    const departureAt = trip?.departureDate && trip?.departureTime
      ? Date.parse(`${String(trip.departureDate).slice(0, 10)}T${String(trip.departureTime)}:00+07:00`)
      : NaN;
    const balanceDueAt = safeNumber(booking.balanceDueAt) || order?.balanceDueAt || (Number.isFinite(departureAt) ? departureAt - 7 * 86_400_000 : undefined);
    const totalSatang = paymentExempt ? 0 : safeNumber(order?.totalSatang) || safeNumber(booking.paymentTotalSatang) || toSatang(trip?.cost);
    const manualPaidSatang = (legacyByBooking.get(String(booking.id)) || []).reduce((sum, payment) => sum + safeNumber(payment.amountSatang), 0);
    const systemPaidSatang = Math.max(0, safeNumber(orderById.get(String(booking.paymentOrderId || ''))?.paidSatang) - manualPaidSatang);
    const paidSatang = manualPaidSatang + systemPaidSatang;
    return {
      bookingId: String(booking.id), tripId: String(booking.tripId), tripName: String(trip?.name || ''), departureDate: String(trip?.departureDate || ''),
      fullName: String(booking.fullName || ''), nickname: String(booking.nickname || ''), phone: String(booking.phone || ''), lineUserId: String(booking.lineUserId || ''), lineUserName: String(booking.lineUserName || ''),
      seatLabel: String(booking.seatLabel || ''), seatType, vanNumber: van?.vanNumber ?? null, totalSatang, manualPaidSatang, systemPaidSatang,
      balanceSatang: Math.max(0, totalSatang - paidSatang), overpaidSatang: Math.max(0, paidSatang - totalSatang), adjustments: order?.adjustments || [], paymentOrderId: booking.paymentOrderId ? String(booking.paymentOrderId) : undefined, paymentExempt,
      balanceDueAt,
      payments: [
        ...(legacyByBooking.get(String(booking.id)) || []).map(payment => ({ id: payment.id, amountSatang: payment.amountSatang, paidAt: payment.paidAt, method: payment.method, note: payment.note, receiptKey: payment.receiptKey, source: 'manual' as const })),
        ...(receiptsByOrder.get(String(booking.paymentOrderId || '')) || []).map(receipt => ({ id: String(receipt.id), amountSatang: receipt.amountSatang, paidAt: receipt.paidAt, recordedAt: receipt.recordedAt, transRef: receipt.transRef, payerName: receipt.payerName, payerBank: receipt.payerBank, registrantName: receipt.registrantName, seatLabel: receipt.seatLabel, receiptKey: receipt.slipKey, reviewRequired: !!receipt.reviewRequired, source: 'system' as const })),
      ].sort((a, b) => a.paidAt - b.paidAt),
    };
  });
  return { rows, total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
}

/** Calculates legacy booking totals server-side so pagination does not affect the summary cards. */
export async function summarizeLegacyBookingCandidates(options: { q?: string; tripId?: string; tripStatus?: 'active' | 'completed' | 'all' } = {}) {
  await ensureIndexes();
  const db = await paymentDb();
  const tripStatus = options.tripStatus || 'active';
  const tripFilter = tripStatus === 'all' ? { status: { $in: ['active', 'completed'] }, cost: { $gt: 0 } } : { status: tripStatus, cost: { $gt: 0 } };
  const trips = await db.collection('trips').find(tripFilter, { projection: { _id: 0, id: 1, cost: 1 } }).toArray();
  const tripMap = new Map(trips.map(trip => [String(trip.id), trip]));
  const tripIds = trips.map(trip => String(trip.id)).filter(id => !options.tripId || options.tripId === 'all' || id === options.tripId);
  if (!tripIds.length) return { total: 0, paid: 0, balance: 0 };
  const filter: Record<string, unknown> = { tripId: { $in: tripIds }, status: { $in: ['approved', 'pending', 'cancel_pending'] } };
  const q = options.q?.trim();
  if (q) {
    const pattern = { $regex: q.slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    filter.$or = [{ fullName: pattern }, { nickname: pattern }, { phone: pattern }, { lineUserName: pattern }];
  }
  const bookings = await db.collection('bookings').find(filter, { projection: { _id: 0, id: 1, tripId: 1, vanId: 1, seatId: 1, paymentOrderId: 1, paymentExempt: 1 } }).toArray();
  if (!bookings.length) return { total: 0, paid: 0, balance: 0 };
  const bookingIds = bookings.map(booking => String(booking.id));
  const orderIds = bookings.map(booking => booking.paymentOrderId).filter(Boolean).map(String);
  const [vans, legacy] = await Promise.all([
    db.collection('vans').find({ id: { $in: bookings.map(booking => booking.vanId).filter(Boolean) } }, { projection: { _id: 0, id: 1, seats: 1 } }).toArray(),
    loadLegacyPayments(bookingIds),
  ]);
  const orders: Pick<PaymentOrder, 'id' | 'totalSatang' | 'paidSatang'>[] = orderIds.length
    ? await db.collection<PaymentOrder>('paymentOrders').find({ id: { $in: orderIds } }, { projection: { _id: 0, id: 1, totalSatang: 1, paidSatang: 1 } }).toArray()
    : [];
  const vanMap = new Map(vans.map(van => [String(van.id), van as { seats?: { id?: string; type?: string }[] }]));
  const orderMap = new Map(orders.map(order => [String(order.id), order]));
  const manualMap = new Map<string, number>();
  for (const payment of legacy) manualMap.set(payment.bookingId, (manualMap.get(payment.bookingId) || 0) + safeNumber(payment.amountSatang));
  const totals = { total: 0, paid: 0, balance: 0 };
  for (const booking of bookings) {
    const van = vanMap.get(String(booking.vanId));
    const seat = van?.seats?.find(item => item.id === booking.seatId);
    const exempt = booking.paymentExempt === true || seat?.type === 'staff' || seat?.type === 'driver';
    const total = exempt ? 0 : safeNumber(orderMap.get(String(booking.paymentOrderId || ''))?.totalSatang) || toSatang(tripMap.get(String(booking.tripId))?.cost);
    const manual = manualMap.get(String(booking.id)) || 0;
    const paid = Math.max(orderMap.get(String(booking.paymentOrderId || ''))?.paidSatang || 0, manual);
    totals.total += total;
    totals.paid += paid;
    totals.balance += Math.max(0, total - paid);
  }
  return totals;
}

export async function recordLegacyPayment(input: { bookingId: string; amountBaht: unknown; paidAt?: unknown; method?: unknown; note?: unknown; receiptKey?: string; receiptContentType?: string }, createdBy: string) {
  await ensureIndexes();
  const db = await paymentDb();
  const booking = await db.collection('bookings').findOne({ id: input.bookingId }, { projection: { _id: 0 } });
  if (!booking) throw new Error('ไม่พบรายการจองที่นั่ง');
  if (!booking.lineUserId) throw new Error('รายการจองนี้ยังไม่ได้ผูกกับบัญชี LINE ของลูกค้า');
  const trip = await db.collection('trips').findOne({ id: booking.tripId, status: 'active' }, { projection: { _id: 0, id: 1, name: 1, cost: 1, departureDate: 1, departureTime: 1 } });
  if (!trip) throw new Error('ทริปนี้ปิดแล้วหรือไม่พบข้อมูลทริป');
  const van = await db.collection('vans').findOne({ id: booking.vanId, tripId: booking.tripId }, { projection: { _id: 0, seats: 1 } });
  const seat = (van?.seats as { id?: string; type?: string }[] | undefined)?.find(item => item.id === booking.seatId);
  if (seat?.type === 'staff' || seat?.type === 'driver') throw new Error('ที่นั่ง Staff/คนขับไม่ต้องบันทึกยอดชำระ');
  const amountSatang = toSatang(input.amountBaht);
  const totalSatang = toSatang(trip.cost);
  const currentOrder = booking.paymentOrderId ? await db.collection<PaymentOrder>('paymentOrders').findOne({ id: booking.paymentOrderId }) : await db.collection<PaymentOrder>('paymentOrders').findOne({ bookingId: booking.id });
  const existingPaid = safeNumber(currentOrder?.paidSatang);
  const previousManualPayments = await db.collection<LegacyPayment>('legacyPayments').find({ bookingId: booking.id }, { projection: { _id: 0, amountSatang: 1 } }).toArray();
  const previousManualPaid = previousManualPayments.reduce((sum, payment) => sum + safeNumber(payment.amountSatang), 0);
  const paidAtNumber = input.paidAt ? Date.parse(String(input.paidAt)) : Date.now();
  if (!Number.isFinite(paidAtNumber)) throw new Error('วันที่ชำระเงินไม่ถูกต้อง');
  const method = input.method === 'cash' || input.method === 'other' ? input.method : 'bank_transfer';
  const now = Date.now();
  const payment: LegacyPayment = { id: randomUUID(), bookingId: String(booking.id), tripId: String(booking.tripId), userId: String(booking.lineUserId), amountSatang, paidAt: paidAtNumber, method, note: typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '', ...(input.receiptKey ? { receiptKey: input.receiptKey, receiptContentType: input.receiptContentType } : {}), createdAt: now, createdBy };
  await db.collection<LegacyPayment>('legacyPayments').insertOne(payment);
  // Keep the order snapshot derived from the manual-payment ledger. This also
  // recovers safely if an older write left the snapshot behind the ledger.
  const paidSatang = Math.max(0, existingPaid - previousManualPaid) + previousManualPaid + amountSatang;
  const departureAt = Date.parse(`${String(trip.departureDate).slice(0, 10)}T${String(trip.departureTime || '00:00')}:00+07:00`);
  const orderId = currentOrder?.id || `legacy-${randomUUID()}`;
  const order: PaymentOrder = currentOrder || {
    id: orderId, userId: String(booking.lineUserId), tripId: String(booking.tripId), tripName: String(trip.name || ''), userName: String(booking.lineUserName || ''),
    plan: 'full', totalSatang, paidSatang: 0, amountSatang: 0, balanceDueAt: Number.isFinite(departureAt) ? departureAt - 7 * 86_400_000 : now, departureAt: Number.isFinite(departureAt) ? departureAt : now,
    createdAt: now, expiresAt: Number.isFinite(departureAt) ? departureAt : now, checkoutCreatedAt: now, status: 'pending', bookingId: String(booking.id), legacyPayment: true,
  };
  if (currentOrder) {
    const updated = await db.collection<PaymentOrder>('paymentOrders').findOneAndUpdate({ id: currentOrder.id, totalSatang }, { $set: { paidSatang, status: statusFor(totalSatang, paidSatang), legacyPayment: true, amountSatang: 0 }, $unset: { qrCode: '', verificationReceivers: '' } }, { returnDocument: 'after', projection: { _id: 0 } });
    if (!updated) throw new Error('รายการชำระเงินถูกแก้ไขพร้อมกัน กรุณาโหลดใหม่');
  } else {
    order.paidSatang = paidSatang; order.status = statusFor(totalSatang, paidSatang);
    await db.collection<PaymentOrder>('paymentOrders').insertOne(order);
    await db.collection('bookings').updateOne({ id: booking.id, paymentOrderId: { $exists: false } }, { $set: { paymentOrderId: orderId } });
  }
  return { payment, order: await db.collection<PaymentOrder>('paymentOrders').findOne({ id: orderId }) };
}

export async function updateLegacyPayment(id: string, input: { amountBaht?: unknown; paidAt?: unknown; method?: unknown; note?: unknown; receiptKey?: string; receiptContentType?: string }, updatedBy: string, remove = false) {
  await ensureIndexes();
  const db = await paymentDb();
  const payments = db.collection<LegacyPayment>('legacyPayments');
  const current = await payments.findOne({ id });
  if (!current) throw new Error('ไม่พบรายการชำระเดิม');
  const order = await db.collection<PaymentOrder>('paymentOrders').findOne({ bookingId: current.bookingId });
  const trip = await db.collection('trips').findOne({ id: current.tripId }, { projection: { _id: 0, cost: 1 } });
  if (!trip) throw new Error('ทริปนี้ปิดแล้ว ไม่สามารถแก้ไขยอดได้');
  const totalSatang = safeNumber(order?.totalSatang) || toSatang(trip.cost);
  const others = await payments.find({ bookingId: current.bookingId, id: { $ne: id } }).toArray();
  const manualOthers = others.reduce((sum, payment) => sum + payment.amountSatang, 0);
  const systemPaid = Math.max(0, safeNumber(order?.paidSatang) - current.amountSatang - manualOthers);
  if (remove) {
    await payments.deleteOne({ id });
  } else {
    const amountSatang = toSatang(input.amountBaht);
    const paidAt = input.paidAt ? Date.parse(String(input.paidAt)) : current.paidAt;
    if (!Number.isFinite(paidAt)) throw new Error('วันที่ชำระเงินไม่ถูกต้อง');
    const method = input.method === 'cash' || input.method === 'other' ? input.method : 'bank_transfer';
    await payments.updateOne({ id }, { $set: { amountSatang, paidAt, method, note: typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '', ...(input.receiptKey ? { receiptKey: input.receiptKey, receiptContentType: input.receiptContentType } : {}), updatedAt: Date.now(), updatedBy } });
  }
  const manualTotal = remove ? manualOthers : manualOthers + toSatang(input.amountBaht);
  const paidTotal = systemPaid + manualTotal;
  if (order) {
    if (paidTotal === 0 && order.legacyPayment && !(await db.collection('paymentReceipts').findOne({ orderId: order.id }))) {
      await db.collection<PaymentOrder>('paymentOrders').deleteOne({ id: order.id });
      await db.collection('bookings').updateOne({ id: current.bookingId, paymentOrderId: order.id }, { $unset: { paymentOrderId: '' } });
    } else {
      await db.collection<PaymentOrder>('paymentOrders').updateOne({ id: order.id }, { $set: { paidSatang: paidTotal, status: statusFor(totalSatang, paidTotal), amountSatang: 0 } });
    }
  }
  return { bookingId: current.bookingId, paidSatang: paidTotal, balanceSatang: Math.max(0, totalSatang - paidTotal), ...(remove || !input.receiptKey ? {} : { receiptKey: input.receiptKey }), ...(current.receiptKey && input.receiptKey && current.receiptKey !== input.receiptKey ? { previousReceiptKey: current.receiptKey } : {}) };
}
