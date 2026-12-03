import { paymentDb, type PaymentOrder, type PaymentReceipt } from './paymentStore';
import { paymentState, PAYMENT_STATE_LABELS, toSatang, type PaymentState } from './paymentRules';
import { loadLegacyPayments, type LegacyPayment } from './legacyPayments';

/** One customer payment order as shown in the admin payment history. */
export type AdminPaymentRow = {
  id: string; tripId: string; tripName: string; departureAt: number; balanceDueAt: number; createdAt: number;
  plan: 'deposit' | 'full'; state: PaymentState; stateLabel: string;
  totalSatang: number; paidSatang: number; balanceSatang: number; overpaidSatang?: number; openInvoiceSatang: number;
  creditUsedSatang: number; cashPaidSatang: number;
  userId: string; userName: string;
  booking: { id: string; fullName: string; nickname: string; phone: string; seatLabel: string; vanNumber: number | null; status: string; paymentOrderId?: string; currentTraveler?: { fullName: string; phone: string } | null; transferHistory?: { fromName: string; toName: string; toPhone: string; changedAt: string }[] } | null;
  receipts: { transRef: string; paidAt: number; recordedAt: number; amountSatang: number; payerName: string; payerBank: string; registrantName: string; seatLabel: string; reviewRequired: boolean; source: 'system' | 'manual'; slipKey?: string; method?: string; note?: string }[];
  adjustments: NonNullable<PaymentOrder['adjustments']>;
  seatHistory: NonNullable<PaymentOrder['seatHistory']>;
  lastVerification: { code: string; message: string; checkedAt: number } | null;
};

export type AdminPaymentPageOptions = { page?: number; pageSize?: number; q?: string; tripId?: string; state?: string; tripStatus?: 'active' | 'completed' | 'all' };

function escapeRegex(value: string) {
  return value.slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function paymentOrderFilter(options: AdminPaymentPageOptions, now: number, searchMatches?: { bookingIds: string[]; orderIds: string[] }): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  const and: Record<string, unknown>[] = [];
  if (options.tripId && options.tripId !== 'all') filter.tripId = options.tripId;
  const q = (options.q || '').trim();
  if (q) {
    const pattern = { $regex: escapeRegex(q), $options: 'i' };
    and.push({ $or: [
      { id: pattern }, { tripName: pattern }, { userName: pattern }, { bookingId: pattern },
      ...(searchMatches?.bookingIds.length ? [{ bookingId: { $in: searchMatches.bookingIds } }] : []),
      ...(searchMatches?.orderIds.length ? [{ id: { $in: searchMatches.orderIds } }] : []),
    ] });
  }
  if (options.state && options.state !== 'all') {
    if (options.state === 'paid') filter.status = 'paid';
    else if (options.state === 'partial') filter.status = 'deposit_paid';
    else if (options.state === 'review') and.push({ $or: [{ status: 'expired' }, { reviewRequired: true }] });
    else if (options.state === 'lapsed') and.push({ $or: [{ status: 'expired' }, { status: 'pending', expiresAt: { $lte: now } }] });
    else if (options.state === 'unpaid') filter.status = 'pending';
    else if (options.state === 'active') and.push({ $nor: [{ status: 'expired' }, { status: 'pending', expiresAt: { $lte: now } }] });
    else if (options.state === 'received' || options.state === 'latest') and.push({ $or: [{ status: 'paid' }, { status: 'deposit_paid' }, { reviewRequired: true }] });
  }
  if (and.length) filter.$and = and;
  return filter;
}

async function searchPaymentMatches(db: Awaited<ReturnType<typeof paymentDb>>, q: string) {
  if (!q.trim()) return { bookingIds: [], orderIds: [] };
  const pattern = { $regex: escapeRegex(q.trim()), $options: 'i' };
  const [bookings, receipts] = await Promise.all([
    db.collection('bookings').find(
      { $or: [{ fullName: pattern }, { nickname: pattern }, { phone: pattern }, { lineUserName: pattern }, { seatLabel: pattern }] },
      { projection: { _id: 0, id: 1, paymentOrderId: 1 } },
    ).toArray(),
    db.collection<PaymentReceipt>('paymentReceipts').find(
      { $or: [{ transRef: pattern }, { payerName: pattern }, { registrantName: pattern }, { seatLabel: pattern }] },
      { projection: { _id: 0, orderId: 1 } },
    ).toArray(),
  ]);
  return {
    bookingIds: bookings.map(booking => String(booking.id)),
    orderIds: [...new Set([
      ...bookings.map(booking => booking.paymentOrderId).filter(Boolean).map(String),
      ...receipts.map(receipt => String(receipt.orderId)),
    ])],
  };
}

export async function loadAdminPayments(now = Date.now(), options: AdminPaymentPageOptions = {}): Promise<AdminPaymentRow[]> {
  const db = await paymentDb();
  const page = Math.max(1, Math.floor(options.page || 1));
  const pageSize = Math.min(20, Math.max(1, Math.floor(options.pageSize || 20)));
  const tripIds = options.tripStatus && options.tripStatus !== 'all'
    ? (await db.collection('trips').find({ status: options.tripStatus }, { projection: { _id: 0, id: 1 } }).toArray()).map(trip => String(trip.id))
    : null;
  const searchMatches = await searchPaymentMatches(db, options.q || '');
  const filter = paymentOrderFilter(options, now, searchMatches);
  if (tripIds) filter.tripId = { $in: tripIds.length ? tripIds : ['__no_matching_trip__'] };
  const cursor = db.collection<PaymentOrder>('paymentOrders').find(filter, {
    // Never expose QR payloads, verification tokens/receivers or claim copies.
    projection: { _id: 0, qrCode: 0, verifyToken: 0, verificationReceivers: 0, bookingClaim: 0, appliedReceipts: 0 },
  }).sort({ createdAt: -1 });
  // The latest-payment view must inspect every matching order before paging,
  // because a balance receipt can be newer than the order's createdAt.
  if (options.page && options.state !== 'latest') cursor.skip((page - 1) * pageSize).limit(pageSize);
  const orders = await cursor.toArray();
  if (!orders.length) return [];
  const orderIds = orders.map(order => order.id);
  const bookingIds = orders.map(order => order.bookingId).filter((id): id is string => !!id);
  const [receipts, bookings] = await Promise.all([
    db.collection<PaymentReceipt>('paymentReceipts').find({ orderId: { $in: orderIds } }, { projection: { _id: 0 } }).sort({ paidAt: 1 }).toArray(),
    db.collection('bookings').find(
      { $or: [{ id: { $in: bookingIds } }, { paymentOrderId: { $in: orderIds } }] },
      { projection: { _id: 0, id: 1, paymentOrderId: 1, fullName: 1, nickname: 1, phone: 1, seatLabel: 1, vanId: 1, status: 1, currentTraveler: 1, transferHistory: 1 } },
    ).toArray(),
  ]);
  const vanIds = [...new Set(bookings.map(booking => booking.vanId).filter(Boolean))];
  const vans = vanIds.length ? await db.collection('vans').find({ id: { $in: vanIds } }, { projection: { _id: 0, id: 1, vanNumber: 1 } }).toArray() : [];
  const legacyPayments = await loadLegacyPayments(bookings.map(booking => String(booking.id)));
  const vanNumber = new Map(vans.map(van => [van.id, typeof van.vanNumber === 'number' ? van.vanNumber : null]));
  const bookingById = new Map(bookings.map(booking => [booking.id, booking]));
  const bookingByOrder = new Map(bookings.filter(booking => booking.paymentOrderId).map(booking => [booking.paymentOrderId, booking]));
  const receiptsByOrder = new Map<string, PaymentReceipt[]>();
  for (const receipt of receipts) receiptsByOrder.set(receipt.orderId, [...(receiptsByOrder.get(receipt.orderId) || []), receipt]);
  const legacyByBooking = new Map<string, LegacyPayment[]>();
  for (const payment of legacyPayments) legacyByBooking.set(payment.bookingId, [...(legacyByBooking.get(payment.bookingId) || []), payment]);

  const rows = orders.map(order => {
    const booking = (order.bookingId && bookingById.get(order.bookingId)) || bookingByOrder.get(order.id) || null;
    const state = paymentState(order, now);
    return {
      id: order.id, tripId: order.tripId, tripName: order.tripName, departureAt: order.departureAt, balanceDueAt: order.balanceDueAt, createdAt: order.createdAt,
      plan: order.plan, state, stateLabel: PAYMENT_STATE_LABELS[state],
      totalSatang: order.totalSatang, paidSatang: order.paidSatang,
      creditUsedSatang: order.creditUsedSatang || 0,
      cashPaidSatang: Math.max(0, order.paidSatang - (order.creditUsedSatang || 0)),
      balanceSatang: Math.max(0, order.totalSatang - order.paidSatang),
      openInvoiceSatang: order.amountSatang || 0,
      userId: order.userId, userName: order.userName || '',
      booking: booking ? {
        id: String(booking.id), fullName: String(booking.fullName || ''), nickname: String(booking.nickname || ''), phone: String(booking.phone || ''),
        seatLabel: String(booking.seatLabel || order.seat?.seatLabel || ''), vanNumber: vanNumber.get(booking.vanId) ?? order.seat?.vanNumber ?? null, status: String(booking.status || ''),
        currentTraveler: booking.currentTraveler ? { fullName: String(booking.currentTraveler.fullName || ''), phone: String(booking.currentTraveler.phone || '') } : null,
        transferHistory: Array.isArray(booking.transferHistory) ? booking.transferHistory.map((item: any) => ({ fromName: String(item.fromName || ''), toName: String(item.toName || ''), toPhone: String(item.toPhone || ''), changedAt: String(item.changedAt || '') })) : [],
      } : null,
      receipts: [
        ...(receiptsByOrder.get(order.id) || []).map(receipt => ({
        transRef: receipt.transRef, paidAt: receipt.paidAt, recordedAt: receipt.recordedAt, amountSatang: receipt.amountSatang,
        payerName: receipt.payerName || '', payerBank: receipt.payerBank || '', registrantName: receipt.registrantName || '',
        seatLabel: receipt.seatLabel || '', reviewRequired: !!receipt.reviewRequired, source: 'system' as const, slipKey: receipt.slipKey,
        })),
        ...(booking ? (legacyByBooking.get(String(booking.id)) || []).map(payment => ({
          transRef: `manual-${payment.id}`, paidAt: payment.paidAt, recordedAt: payment.createdAt, amountSatang: payment.amountSatang,
          payerName: '', payerBank: payment.method, registrantName: booking.fullName || '', seatLabel: booking.seatLabel || '', reviewRequired: false,
          source: 'manual' as const, slipKey: payment.receiptKey, method: payment.method, note: payment.note,
        })) : []),
      ],
      adjustments: order.adjustments || [],
      seatHistory: order.seatHistory || [],
      lastVerification: order.lastVerification ? { code: order.lastVerification.code, message: order.lastVerification.message, checkedAt: order.lastVerification.checkedAt } : null,
    };
  });
  if (options.state === 'latest') {
    rows.sort((a, b) => {
      const latest = (row: AdminPaymentRow) => row.receipts.reduce((max, receipt) => Math.max(max, receipt.paidAt || receipt.recordedAt || 0), 0);
      return latest(b) - latest(a) || b.createdAt - a.createdAt;
    });
    return rows.slice((page - 1) * pageSize, page * pageSize);
  }
  return rows;
}

export async function countAdminPayments(now = Date.now(), options: AdminPaymentPageOptions = {}) {
  const db = await paymentDb();
  const tripIds = options.tripStatus && options.tripStatus !== 'all'
    ? (await db.collection('trips').find({ status: options.tripStatus }, { projection: { _id: 0, id: 1 } }).toArray()).map(trip => String(trip.id))
    : null;
  const searchMatches = await searchPaymentMatches(db, options.q || '');
  const filter = paymentOrderFilter(options, now, searchMatches);
  if (tripIds) filter.tripId = { $in: tripIds.length ? tripIds : ['__no_matching_trip__'] };
  return db.collection<PaymentOrder>('paymentOrders').countDocuments(filter);
}

/** Aggregates totals for the active filters without loading every row into the browser. */
export async function summarizeAdminPayments(now = Date.now(), options: AdminPaymentPageOptions = {}) {
  const db = await paymentDb();
  const tripIds = options.tripStatus && options.tripStatus !== 'all'
    ? (await db.collection('trips').find({ status: options.tripStatus }, { projection: { _id: 0, id: 1 } }).toArray()).map(trip => String(trip.id))
    : null;
  const searchMatches = await searchPaymentMatches(db, options.q || '');
  const filter = paymentOrderFilter(options, now, searchMatches);
  if (tripIds) filter.tripId = { $in: tripIds.length ? tripIds : ['__no_matching_trip__'] };
  const cursor = db.collection<PaymentOrder>('paymentOrders').find(filter, { projection: { _id: 0, totalSatang: 1, paidSatang: 1 } });
  const totals = { total: 0, paid: 0, balance: 0 };
  for await (const order of cursor) {
    totals.total += order.totalSatang || 0;
    totals.paid += order.paidSatang || 0;
    totals.balance += Math.max(0, (order.totalSatang || 0) - (order.paidSatang || 0));
  }
  return totals;
}

export type PaymentFilter = { q?: string; tripId?: string; state?: string };

/** Search across customer, LINE name, phone, seat, trip, order ID and transfer reference. */
export function filterPayments(rows: AdminPaymentRow[], filter: PaymentFilter): AdminPaymentRow[] {
  const q = (filter.q || '').trim().toLowerCase();
  return rows.filter(row => {
    if (filter.tripId && filter.tripId !== 'all' && row.tripId !== filter.tripId) return false;
    if (filter.state && filter.state !== 'all') {
      // "active" hides abandoned checkouts that never received money.
      if (filter.state === 'active' ? row.state === 'lapsed' : row.state !== filter.state) return false;
    }
    if (!q) return true;
    const haystack = [
      row.id, row.tripName, row.userName, row.booking?.fullName, row.booking?.nickname, row.booking?.phone, row.booking?.seatLabel,
      ...row.receipts.flatMap(receipt => [receipt.transRef, receipt.payerName, receipt.registrantName]),
    ].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(q);
  });
}

/** Manually confirms one verified-but-unapplied/reviewed slip after an admin has checked it. */
export async function confirmReviewPayment(orderId: string, note: unknown, by: string) {
  const reason = typeof note === 'string' ? note.trim().slice(0, 300) : '';
  if (!reason) throw new Error('กรุณาระบุเหตุผลในการยืนยันยอด');
  const db = await paymentDb();
  const orders = db.collection<PaymentOrder>('paymentOrders');
  const receipts = db.collection<PaymentReceipt>('paymentReceipts');
  const order = await orders.findOne({ id: orderId });
  if (!order) throw new Error('ไม่พบรายการชำระเงิน');
  if (!order.reviewRequired && order.status !== 'expired') throw new Error('รายการนี้ไม่อยู่ในสถานะรอการยืนยัน');
  const reviewReceipts = await receipts.find({ orderId, reviewRequired: true }).sort({ recordedAt: -1 }).toArray();
  if (reviewReceipts.length !== 1) throw new Error(reviewReceipts.length ? 'พบสลิปที่รอตรวจสอบมากกว่าหนึ่งรายการ กรุณาตรวจสอบแยกเป็นรายสลิป' : 'ไม่พบสลิปที่รอการยืนยัน');
  const receipt = reviewReceipts[0];
  const alreadyCounted = (order.appliedReceipts || []).includes(receipt.transactionKey);
  const paidSatang = order.paidSatang + (alreadyCounted ? 0 : receipt.amountSatang);
  if (paidSatang > order.totalSatang) throw new Error('ยอดสลิปสูงกว่ายอดที่ต้องชำระ ไม่สามารถยืนยันอัตโนมัติได้');
  const updated = await orders.findOneAndUpdate(
    { id: orderId, reviewRequired: order.reviewRequired, paidSatang: order.paidSatang, status: order.status },
    {
      $set: { paidSatang, status: paidSatang >= order.totalSatang ? 'paid' : paidSatang > 0 ? 'deposit_paid' : 'pending', amountSatang: 0 },
      $unset: { reviewRequired: '', verifyToken: '', verifyUntil: '', qrCode: '', verificationReceivers: '' },
      ...(alreadyCounted ? {} : { $addToSet: { appliedReceipts: receipt.transactionKey } }),
    },
    { returnDocument: 'after', projection: { _id: 0 } },
  );
  if (!updated) throw new Error('รายการถูกเปลี่ยนแปลงระหว่างตรวจสอบ กรุณาโหลดใหม่แล้วลองอีกครั้ง');
  await receipts.updateOne({ transactionKey: receipt.transactionKey, orderId }, { $set: { applied: true, reviewRequired: false } });
  return { order: updated, receipt, note: reason, by };
}

/**
 * Changes the amount a customer owes on one order (e.g. a discount or extra
 * charge). The balance is recalculated from the verified paid amount. Only
 * active orders can be changed, and never while a slip is being verified. An
 * unpaid balance QR is withdrawn so the customer is asked for the new amount.
 */
export async function adjustOrderTotal(orderId: string, totalBaht: unknown, note: unknown, by: string) {
  const totalSatang = toSatang(totalBaht);
  const reason = typeof note === 'string' ? note.trim().slice(0, 300) : '';
  if (!reason) throw new Error('กรุณาระบุเหตุผลในการแก้ไขยอด');
  const orders = (await paymentDb()).collection<PaymentOrder>('paymentOrders');
  const order = await orders.findOne({ id: orderId });
  if (!order) throw new Error('ไม่พบรายการชำระเงิน');
  if (!['pending', 'deposit_paid', 'paid'].includes(order.status)) throw new Error('รายการนี้อยู่ในสถานะที่ไม่สามารถแก้ไขยอดได้');
  if (totalSatang < order.paidSatang) throw new Error(`ยอดใหม่ต้องไม่น้อยกว่ายอดที่ชำระแล้ว ฿${(order.paidSatang / 100).toLocaleString('th-TH')}`);
  const now = Date.now();
  const updated = await orders.findOneAndUpdate(
    {
      id: orderId, totalSatang: order.totalSatang, paidSatang: order.paidSatang, status: { $in: ['pending', 'deposit_paid', 'paid'] },
      $or: [{ verifyUntil: { $exists: false } }, { verifyUntil: { $lt: now } }],
    },
    {
      $set: { totalSatang, status: totalSatang === order.paidSatang ? 'paid' : order.paidSatang > 0 ? 'deposit_paid' : 'pending', amountSatang: 0 },
      $unset: { qrCode: '', verificationReceivers: '', verifyToken: '', verifyUntil: '', lastVerification: '' },
      $push: { adjustments: { fromSatang: order.totalSatang, toSatang: totalSatang, note: reason, by, at: now } },
    },
    { returnDocument: 'after', projection: { _id: 0 } },
  );
  if (!updated) throw new Error('ลูกค้ากำลังส่งสลิปหรือรายการเพิ่งเปลี่ยน กรุณาโหลดใหม่แล้วลองอีกครั้ง');
  return updated;
}

/** Changes the balance deadline for one payment order only. */
export async function adjustOrderBalanceDue(orderId: string, dueDate: unknown, note: unknown, by: string) {
  const date = typeof dueDate === 'string' ? dueDate.trim() : '';
  const reason = typeof note === 'string' ? note.trim().slice(0, 300) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('กรุณาระบุวันครบกำหนดให้ถูกต้อง');
  if (!reason) throw new Error('กรุณาระบุเหตุผลในการแก้ไขวันครบกำหนด');
  const dueAt = Date.parse(`${date}T23:59:59.999+07:00`);
  if (!Number.isFinite(dueAt)) throw new Error('วันครบกำหนดไม่ถูกต้อง');
  const orders = (await paymentDb()).collection<PaymentOrder>('paymentOrders');
  const order = await orders.findOne({ id: orderId });
  if (!order) throw new Error('ไม่พบรายการชำระเงิน');
  if (!['pending', 'deposit_paid', 'paid'].includes(order.status)) throw new Error('รายการนี้อยู่ในสถานะที่ไม่สามารถแก้ไขวันครบกำหนดได้');
  if (dueAt >= order.departureAt) throw new Error('วันครบกำหนดต้องอยู่ก่อนวันเดินทาง');
  const updated = await orders.findOneAndUpdate(
    { id: orderId, balanceDueAt: order.balanceDueAt, status: { $in: ['pending', 'deposit_paid', 'paid'] } },
    { $set: { balanceDueAt: dueAt } },
    { returnDocument: 'after', projection: { _id: 0 } },
  );
  if (!updated) throw new Error('รายการถูกแก้ไขระหว่างดำเนินการ กรุณาโหลดใหม่แล้วลองอีกครั้ง');
  return updated;
}
