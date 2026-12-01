import { randomUUID } from 'node:crypto';
import { getMongoDb } from './mongodb';
import { toSatang } from './paymentRules';

// ── Types ──────────────────────────────────────────────────────────────────
export type EntryType = 'income' | 'expense';
export type AccountCategory = { id: string; type: EntryType; name: string; order: number; system?: 'other' | 'partner_compensation' };
export type AccountEntry = {
  id: string; type: EntryType; categoryId: string; tripId: string | null;
  amountSatang: number; date: string; description: string;
  /** Expense paid out of a partner's own pocket (an advance to be reimbursed). */
  paidByPartnerId?: string | null;
  /** Partner who received this payment (partner compensation). */
  payeePartnerId?: string | null;
  createdAt: number; createdBy: string; updatedAt?: number; updatedBy?: string;
};
export type Partner = { id: string; name: string; phone: string; sharePercent: number; lineUserId?: string | null; adminId?: string | null; note: string; createdAt: number };
export type PartnerTransaction = { id: string; partnerId: string; kind: 'reimbursement' | 'profit_payout'; tripId?: string | null; amountSatang: number; date: string; description: string; createdAt: number; createdBy: string };
export type PartnerTripOverride = { tripId: string; partnerId: string; percent: number; updatedAt?: number; updatedBy?: string };

type TripRow = { id: string; name: string; departureDate?: string; durationDays?: number; status?: string; cost?: number; completedAt?: number | null };
type OrderRow = { id: string; tripId: string; bookingId?: string; userName?: string; createdAt?: number; totalSatang: number; paidSatang: number; amountSatang?: number; creditUsedSatang?: number; status: string; reviewRequired?: boolean; autoCancelledAt?: number; autoCancelReason?: string };
type BookingRow = { id?: string; tripId: string; status: string; fullName?: string; seatLabel?: string; vanId?: string; seatId?: string; lineUserId?: string | null; adminPartnerId?: string | null; paymentOrderId?: string; paymentTotalSatang?: number; paymentExempt?: boolean; seatType?: string };
type PaymentLineRow = { orderId: string; amountSatang: number; paidAt: number; source: 'slip' | 'manual' };

export const PAYMENT_INCOME_CATEGORY = { id: 'customer-payments', name: 'ค่าทริปจากลูกทริป (ระบบชำระเงิน)' };

const DEFAULT_CATEGORIES: Omit<AccountCategory, 'id'>[] = [
  ...['ค่ารถ', 'ค่าไกด์', 'ค่าลูกหาบ', 'ค่าธรรมเนียม', 'ค่าอาหาร', 'ค่าอุปกรณ์', 'ค่ารถตู้', 'ค่าน้ำมัน'].map((name, order) => ({ type: 'expense' as const, name, order })),
  { type: 'expense', name: 'ค่าตอบแทนหุ้นส่วน', order: 90, system: 'partner_compensation' },
  { type: 'expense', name: 'อื่น ๆ', order: 99, system: 'other' },
  { type: 'income', name: 'ค่าทริป (รับนอกระบบ)', order: 0 },
  { type: 'income', name: 'ค่าบริการเสริม', order: 1 },
  { type: 'income', name: 'อื่น ๆ', order: 99, system: 'other' },
];

// ── Pure calculations (unit-tested) ────────────────────────────────────────
export type TripAccount = {
  tripId: string; name: string; departureDate: string; status: string; passengers: number;
  paymentIncomeSatang: number; otherIncomeSatang: number; incomeSatang: number;
  creditPaymentSatang: number; cashPaymentSatang: number;
  expenseSatang: number; profitSatang: number; outstandingSatang: number; reviewOrders: number;
  costPerPassengerSatang: number | null;
  incomeByCategory: Record<string, number>; expenseByCategory: Record<string, number>;
  centralReserveSatang: number; distributableProfitSatang: number;
  partnerShares: PartnerTripShare[];
  paymentDetails: TripPaymentDetail[];
};
export type TripPaymentDetail = { id: string; userName: string; fullName: string; vanNumber?: number | null; seatLabel: string; bookingId?: string; bookingStatus?: string; paidSatang: number; totalSatang: number; status: string; label: string; date: string; autoCancelledAt?: number; autoCancelReason?: string };
export type PartnerTripShare = { partnerId: string; attending: boolean; percent: number; amountSatang: number; paidSatang: number; remainingSatang: number };
export type PartnerAccount = Partner & {
  advancedSatang: number; reimbursedSatang: number; owedSatang: number; compensationSatang: number; profitShareSatang: number;
};
export type AccountingSummary = {
  overview: {
    openTrips: number; closedTrips: number; incomeSatang: number; paymentIncomeSatang: number; otherIncomeSatang: number;
    expenseSatang: number; tripExpenseSatang: number; overheadExpenseSatang: number;
    profitSatang: number; outstandingSatang: number; owedToPartnersSatang: number; centralReserveSatang: number; centralFundSatang: number;
  };
  trips: TripAccount[];
  overhead: { incomeSatang: number; expenseSatang: number; expenseByCategory: Record<string, number>; incomeByCategory: Record<string, number> };
  partners: PartnerAccount[];
};

/** Money actually received for an order (all verified slips, incl. ones awaiting review). */
const received = (order: OrderRow) => Math.max(0, order.paidSatang || 0);
/** Still owed on an order that has started paying (abandoned checkouts are not debts). */
const outstanding = (order: OrderRow) => !order.autoCancelledAt && (
  order.status === 'deposit_paid'
  || (order.status === 'paid' && order.totalSatang > order.paidSatang)
  || (order.status === 'pending' && !!order.bookingId)
) ? Math.max(0, order.totalSatang - order.paidSatang) : 0;

/**
 * Keep accounting aligned with the booking-payment view. Older bookings can
 * have no payment order yet, while newer repair orders can still be pending.
 * Both are real customer balances when the booking is still active.
 */
function addBookingLedgerOrders(trips: TripRow[], orders: OrderRow[], bookings: BookingRow[]) {
  const tripCost = new Map(trips.map(trip => [trip.id, trip.cost]));
  const byId = new Map(orders.map(order => [order.id, order]));
  const byBooking = new Map<string, OrderRow>();
  for (const order of orders) if (order.bookingId) byBooking.set(order.bookingId, order);

  const linked = bookings.map(booking => {
    const existing = (booking.paymentOrderId ? byId.get(booking.paymentOrderId) : undefined)
      || (booking.id ? byBooking.get(booking.id) : undefined);
    if (existing && booking.id && !existing.bookingId) {
      const linkedOrder = { ...existing, bookingId: booking.id };
      byId.set(existing.id, linkedOrder);
      byBooking.set(booking.id, linkedOrder);
      return linkedOrder;
    }
    return existing;
  });

  const extra = bookings
    .filter(booking => booking.id && ['approved', 'pending', 'cancel_pending'].includes(booking.status))
    .filter(booking => !booking.paymentExempt && !['staff', 'driver'].includes(booking.seatType || ''))
    .filter(booking => !linked.some(order => order?.bookingId === booking.id))
    .map(booking => {
      const configuredTotal = Number(booking.paymentTotalSatang);
      const tripTotal = Number(tripCost.get(booking.tripId));
      const totalSatang = Number.isFinite(configuredTotal) && configuredTotal > 0
        ? configuredTotal
        : Number.isFinite(tripTotal) && tripTotal > 0 ? toSatang(tripTotal) : 0;
      return {
        id: `booking-ledger-${booking.id}`, tripId: booking.tripId, bookingId: booking.id,
        totalSatang, paidSatang: 0, status: 'pending',
      } satisfies OrderRow;
    })
    .filter(order => order.totalSatang > 0);

  return [...byId.values(), ...extra];
}

/** Reconcile manual payments with the payment-order snapshot for legacy bookings. */
async function reconcileLegacyPayments(db: Awaited<ReturnType<typeof getMongoDb>>, orders: OrderRow[]) {
  const bookingIds = orders.map(order => order.bookingId).filter((id): id is string => !!id);
  if (!bookingIds.length) return orders;
  const payments = await db.collection<{ bookingId: string; amountSatang?: number }>('legacyPayments')
    .find({ bookingId: { $in: bookingIds } }, { projection: { _id: 0, bookingId: 1, amountSatang: 1 } }).toArray();
  const manualByBooking = new Map<string, number>();
  for (const payment of payments) manualByBooking.set(payment.bookingId, (manualByBooking.get(payment.bookingId) || 0) + Math.max(0, payment.amountSatang || 0));
  return orders.map(order => {
    const manualPaid = manualByBooking.get(order.bookingId || '') || 0;
    if (manualPaid <= order.paidSatang || order.autoCancelledAt) return order;
    return { ...order, paidSatang: manualPaid, status: manualPaid >= order.totalSatang ? 'paid' : 'deposit_paid' };
  });
}

export function summarizeAccounts(input: { trips: TripRow[]; orders: OrderRow[]; bookings: BookingRow[]; entries: AccountEntry[]; partners: Partner[]; partnerTransactions: PartnerTransaction[]; partnerTripOverrides?: PartnerTripOverride[]; paymentLines?: Map<string, PaymentLineRow[]>; bookingDetails?: Map<string, { fullName?: string; seatLabel?: string; vanNumber?: number | null; bookingStatus?: string }> }): AccountingSummary {
  const tripMap = new Map<string, TripAccount>();
  const blank = (trip: TripRow): TripAccount => ({
    tripId: trip.id, name: trip.name, departureDate: trip.departureDate || '', status: trip.status || 'active', passengers: 0,
    paymentIncomeSatang: 0, otherIncomeSatang: 0, incomeSatang: 0, expenseSatang: 0, profitSatang: 0, outstandingSatang: 0, reviewOrders: 0,
    creditPaymentSatang: 0, cashPaymentSatang: 0, centralReserveSatang: 0, distributableProfitSatang: 0, partnerShares: [],
    costPerPassengerSatang: null, incomeByCategory: {}, expenseByCategory: {},
    paymentDetails: [],
  });
  for (const trip of input.trips) tripMap.set(trip.id, blank(trip));
  const tripFor = (id: string) => {
    let account = tripMap.get(id);
    // Keep orphaned historical records visible in the unfiltered ledger, but
    // do not classify them as completed trips for status-based reporting.
    if (!account) { account = blank({ id, name: 'ทริปที่ถูกลบ', status: 'deleted' }); tripMap.set(id, account); }
    return account;
  };
  const add = (bucket: Record<string, number>, key: string, satang: number) => { bucket[key] = (bucket[key] || 0) + satang; };

  for (const booking of input.bookings) if (booking.status === 'approved' && tripMap.has(booking.tripId)) tripFor(booking.tripId).passengers += 1;
  for (const order of input.orders) {
    if (!received(order) && !outstanding(order)) continue;
    const trip = tripFor(order.tripId);
    trip.paymentIncomeSatang += received(order);
    if (received(order)) {
      const lines = [...(input.paymentLines?.get(order.id) || [])].sort((a, b) => a.paidAt - b.paidAt);
      const totalLines = lines.reduce((sum, line) => sum + Math.max(0, line.amountSatang), 0);
      if (totalLines < received(order)) lines.push({ orderId: order.id, amountSatang: received(order) - totalLines, paidAt: order.createdAt || Date.now(), source: 'slip' });
      let cumulative = 0;
      for (const line of lines) {
        const amount = Math.max(0, Math.min(line.amountSatang, received(order) - cumulative));
        if (!amount) continue;
        cumulative += amount;
        const booking = order.bookingId ? input.bookingDetails?.get(order.bookingId) : undefined;
        trip.paymentDetails.push({ id: `${order.id}:${line.source}:${line.paidAt}:${cumulative}`, userName: order.userName || 'ไม่ระบุชื่อ', fullName: booking?.fullName || '-', vanNumber: booking?.vanNumber, seatLabel: booking?.seatLabel || '-', bookingId: order.bookingId, bookingStatus: booking?.bookingStatus, paidSatang: amount, totalSatang: order.totalSatang, status: order.autoCancelledAt ? 'cancelled-retained' : order.status, label: cumulative >= order.totalSatang ? (cumulative === amount ? 'ชำระครบ' : 'ชำระส่วนที่เหลือ') : cumulative === amount ? 'มัดจำ' : 'ชำระเพิ่มเติม', date: line.paidAt ? new Date(line.paidAt).toISOString().slice(0, 10) : '', autoCancelledAt: order.autoCancelledAt, autoCancelReason: order.autoCancelReason });
      }
    }
    trip.creditPaymentSatang += Math.min(received(order), Math.max(0, order.creditUsedSatang || 0));
    trip.cashPaymentSatang += Math.max(0, received(order) - Math.max(0, order.creditUsedSatang || 0));
    if (received(order)) add(trip.incomeByCategory, PAYMENT_INCOME_CATEGORY.id, received(order));
    trip.outstandingSatang += outstanding(order);
    if (order.status === 'expired' || order.reviewRequired) trip.reviewOrders += 1;
  }

  const overhead = { incomeSatang: 0, expenseSatang: 0, expenseByCategory: {} as Record<string, number>, incomeByCategory: {} as Record<string, number> };
  for (const entry of input.entries) {
    const target = entry.tripId ? tripFor(entry.tripId) : null;
    if (entry.type === 'income') {
      if (target) { target.otherIncomeSatang += entry.amountSatang; add(target.incomeByCategory, entry.categoryId, entry.amountSatang); }
      else { overhead.incomeSatang += entry.amountSatang; add(overhead.incomeByCategory, entry.categoryId, entry.amountSatang); }
    } else if (target) { target.expenseSatang += entry.amountSatang; add(target.expenseByCategory, entry.categoryId, entry.amountSatang); }
    else { overhead.expenseSatang += entry.amountSatang; add(overhead.expenseByCategory, entry.categoryId, entry.amountSatang); }
  }

  const trips = [...tripMap.values()].map(trip => {
    const incomeSatang = trip.paymentIncomeSatang + trip.otherIncomeSatang;
    return { ...trip, incomeSatang, profitSatang: incomeSatang - trip.expenseSatang, costPerPassengerSatang: trip.passengers ? Math.round(trip.expenseSatang / trip.passengers) : null };
  }).sort((a, b) => (b.departureDate || '').localeCompare(a.departureDate || ''));

  // Partner participation is inferred from the partner's linked account and
  // an approved booking on that trip. The 20% reserve is kept centrally;
  // the remaining 80% follows the agreed 40/40/20 or 40/30/30 rule.
  for (const trip of trips) {
    const bookingUsers = new Set(input.bookings.filter(b => b.tripId === trip.tripId && b.status === 'approved' && b.lineUserId).map(b => b.lineUserId as string));
    const bookingAdminIds = new Set(input.bookings.filter(b => b.tripId === trip.tripId && b.status === 'approved' && b.adminPartnerId).map(b => b.adminPartnerId as string));
    const attending = input.partners.filter(p => (p.lineUserId && bookingUsers.has(p.lineUserId)) || (p.adminId && bookingAdminIds.has(p.adminId)));
    const profit = Math.max(0, trip.profitSatang);
    const centralReserveSatang = Math.round(profit * 0.20);
    const distributableProfitSatang = profit - centralReserveSatang;
    const allAttend = input.partners.length > 0 && attending.length === input.partners.length;
    const canUseFortyRule = attending.length > 0 && attending.length * 40 < 100 && attending.length < input.partners.length;
    const nonAttending = input.partners.filter(p => !attending.some(a => a.id === p.id));
    const overrides = new Map((input.partnerTripOverrides || []).filter(item => item.tripId === trip.tripId).map(item => [item.partnerId, item.percent]));
    const hasOverrides = overrides.size > 0;
    const partnerShares = input.partners.map(partner => {
      const isAttending = attending.some(a => a.id === partner.id);
      const percent = hasOverrides ? (overrides.get(partner.id) || 0) : allAttend ? 100 / input.partners.length
        : canUseFortyRule ? (isAttending ? 40 : (100 - attending.length * 40) / Math.max(1, nonAttending.length))
        : 100 / Math.max(1, input.partners.length);
      const amountSatang = Math.round(distributableProfitSatang * percent / 100);
      const paidSatang = input.partnerTransactions.filter(t => t.kind === 'profit_payout' && t.tripId === trip.tripId && t.partnerId === partner.id).reduce((s, t) => s + t.amountSatang, 0);
      return { partnerId: partner.id, attending: isAttending, percent, amountSatang, paidSatang, remainingSatang: Math.max(0, amountSatang - paidSatang) };
    });
    trip.centralReserveSatang = centralReserveSatang;
    trip.distributableProfitSatang = distributableProfitSatang;
    trip.partnerShares = partnerShares;
  }

  const paymentIncomeSatang = trips.reduce((s, t) => s + t.paymentIncomeSatang, 0);
  const otherIncomeSatang = trips.reduce((s, t) => s + t.otherIncomeSatang, 0) + overhead.incomeSatang;
  const tripExpenseSatang = trips.reduce((s, t) => s + t.expenseSatang, 0);
  const incomeSatang = paymentIncomeSatang + otherIncomeSatang;
  const expenseSatang = tripExpenseSatang + overhead.expenseSatang;
  const profitSatang = incomeSatang - expenseSatang;
  const centralReserveSatang = trips.filter(t => t.status === 'completed').reduce((s, t) => s + t.centralReserveSatang, 0);

  const partners = input.partners.map(partner => {
    const advancedSatang = input.entries.filter(e => e.type === 'expense' && e.paidByPartnerId === partner.id).reduce((s, e) => s + e.amountSatang, 0);
    const reimbursedSatang = input.partnerTransactions.filter(t => t.partnerId === partner.id && t.kind === 'reimbursement').reduce((s, t) => s + t.amountSatang, 0);
    const compensationSatang = input.entries.filter(e => e.type === 'expense' && e.payeePartnerId === partner.id).reduce((s, e) => s + e.amountSatang, 0);
    return {
      ...partner, advancedSatang, reimbursedSatang, owedSatang: advancedSatang - reimbursedSatang, compensationSatang,
      profitShareSatang: Math.round(profitSatang * (partner.sharePercent || 0) / 100),
    };
  });

  const known = trips.filter(t => input.trips.some(trip => trip.id === t.tripId));
  return {
    overview: {
      openTrips: known.filter(t => t.status !== 'completed').length, closedTrips: known.filter(t => t.status === 'completed').length,
      incomeSatang, paymentIncomeSatang, otherIncomeSatang, expenseSatang, tripExpenseSatang, overheadExpenseSatang: overhead.expenseSatang,
      profitSatang, outstandingSatang: trips.reduce((s, t) => s + t.outstandingSatang, 0),
      owedToPartnersSatang: partners.reduce((s, p) => s + Math.max(0, p.owedSatang), 0),
      centralReserveSatang, centralFundSatang: centralReserveSatang + overhead.incomeSatang - overhead.expenseSatang,
    },
    trips, overhead, partners,
  };
}

// ── Validation ─────────────────────────────────────────────────────────────
const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const isoDate = (value: unknown) => {
  const date = text(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error('วันที่ไม่ถูกต้อง');
  return date;
};
const money = (value: unknown) => {
  try { return toSatang(value); } catch { throw new Error('จำนวนเงินต้องมากกว่า 0 และมีทศนิยมไม่เกิน 2 ตำแหน่ง'); }
};

// ── Storage ────────────────────────────────────────────────────────────────
const col = async <T extends object>(name: string) => (await getMongoDb()).collection<T>(name);

export async function listCategories(): Promise<AccountCategory[]> {
  const categories = await col<AccountCategory>('accountCategories');
  if (await categories.countDocuments({}, { limit: 1 }) === 0) {
    // First use: seed the default categories once (upsert by name keeps it idempotent).
    for (const category of DEFAULT_CATEGORIES) {
      await categories.updateOne({ type: category.type, name: category.name }, { $setOnInsert: { ...category, id: randomUUID() } }, { upsert: true });
    }
  }
  return categories.find({}, { projection: { _id: 0 } }).sort({ type: 1, order: 1, name: 1 }).toArray() as Promise<AccountCategory[]>;
}

export async function saveCategory(input: { id?: string; type?: unknown; name?: unknown }) {
  const categories = await col<AccountCategory>('accountCategories');
  const name = text(input.name, 80);
  if (!name) throw new Error('กรุณาระบุชื่อหมวดหมู่');
  if (input.id) {
    const current = await categories.findOne({ id: input.id });
    if (!current) throw new Error('ไม่พบหมวดหมู่');
    if (await categories.findOne({ type: current.type, name, id: { $ne: input.id } })) throw new Error('มีหมวดหมู่ชื่อนี้แล้ว');
    await categories.updateOne({ id: input.id }, { $set: { name } });
    return { ...current, name };
  }
  const type = input.type === 'income' ? 'income' : input.type === 'expense' ? 'expense' : null;
  if (!type) throw new Error('ประเภทหมวดหมู่ไม่ถูกต้อง');
  if (await categories.findOne({ type, name })) throw new Error('มีหมวดหมู่ชื่อนี้แล้ว');
  const last = await categories.find({ type, system: { $exists: false } }).sort({ order: -1 }).limit(1).toArray();
  const category: AccountCategory = { id: randomUUID(), type, name, order: (last[0]?.order ?? -1) + 1 };
  await categories.insertOne({ ...category });
  return category;
}

/** Deleting a category moves its entries to that type's "อื่น ๆ" category. */
export async function deleteCategory(id: string) {
  const categories = await col<AccountCategory>('accountCategories');
  const category = await categories.findOne({ id });
  if (!category) throw new Error('ไม่พบหมวดหมู่');
  if (category.system) throw new Error('หมวดหมู่ของระบบลบไม่ได้');
  const other = await categories.findOne({ type: category.type, system: 'other' });
  if (!other) throw new Error('ไม่พบหมวดหมู่ "อื่น ๆ" สำหรับย้ายรายการ');
  const moved = await (await col<AccountEntry>('accountEntries')).updateMany({ categoryId: id }, { $set: { categoryId: other.id } });
  await categories.deleteOne({ id });
  return { moved: moved.modifiedCount, to: other.name };
}

export async function saveEntry(input: Record<string, unknown>, by: string, id?: string) {
  const [categories, entries, partners, trips] = await Promise.all([col<AccountCategory>('accountCategories'), col<AccountEntry>('accountEntries'), col<Partner>('partners'), col<TripRow>('trips')]);
  const category = await categories.findOne({ id: text(input.categoryId, 64) });
  if (!category) throw new Error('กรุณาเลือกหมวดหมู่');
  const tripId = text(input.tripId, 100) || null;
  if (tripId && !await trips.findOne({ id: tripId })) throw new Error('ไม่พบทริปที่เลือก');
  const partnerRef = async (value: unknown) => {
    const partnerId = text(value, 64) || null;
    if (partnerId && !await partners.findOne({ id: partnerId })) throw new Error('ไม่พบหุ้นส่วนที่เลือก');
    return partnerId;
  };
  const paidByPartnerId = category.type === 'expense' ? await partnerRef(input.paidByPartnerId) : null;
  const payeePartnerId = category.type === 'expense' ? await partnerRef(input.payeePartnerId) : null;
  if (category.system === 'partner_compensation' && !payeePartnerId) throw new Error('ค่าตอบแทนหุ้นส่วนต้องระบุหุ้นส่วนผู้รับ');
  const fields = {
    type: category.type, categoryId: category.id, tripId, amountSatang: money(input.amount), date: isoDate(input.date),
    description: text(input.description, 300), paidByPartnerId, payeePartnerId,
  };
  if (id) {
    const result = await entries.findOneAndUpdate({ id }, { $set: { ...fields, updatedAt: Date.now(), updatedBy: by } }, { returnDocument: 'after', projection: { _id: 0 } });
    if (!result) throw new Error('ไม่พบรายการ');
    return result;
  }
  const entry: AccountEntry = { id: randomUUID(), ...fields, createdAt: Date.now(), createdBy: by };
  await entries.insertOne({ ...entry });
  return entry;
}

export async function deleteEntry(id: string) {
  const result = await (await col<AccountEntry>('accountEntries')).deleteOne({ id });
  if (!result.deletedCount) throw new Error('ไม่พบรายการ');
}

export async function savePartner(input: Record<string, unknown>, id?: string) {
  const partners = await col<Partner>('partners');
  const name = text(input.name, 100);
  if (!name) throw new Error('กรุณาระบุชื่อหุ้นส่วน');
  const share = input.sharePercent === '' || input.sharePercent === undefined ? 0 : Number(input.sharePercent);
  if (!Number.isFinite(share) || share < 0 || share > 100) throw new Error('สัดส่วนหุ้นต้องอยู่ระหว่าง 0–100%');
  const lineUserId = text(input.lineUserId, 120) || null;
  const adminId = text(input.adminId, 120) || null;
  if (lineUserId && await partners.findOne({ lineUserId, ...(id ? { id: { $ne: id } } : {}) })) throw new Error('บัญชีนี้ถูกผูกกับหุ้นส่วนคนอื่นแล้ว');
  if (adminId && await partners.findOne({ adminId, ...(id ? { id: { $ne: id } } : {}) })) throw new Error('บัญชี Admin นี้ถูกผูกกับหุ้นส่วนคนอื่นแล้ว');
  const fields = { name, phone: text(input.phone, 30), sharePercent: Math.round(share * 100) / 100, lineUserId, adminId, note: text(input.note, 300) };
  if (id) {
    const result = await partners.findOneAndUpdate({ id }, { $set: fields }, { returnDocument: 'after', projection: { _id: 0 } });
    if (!result) throw new Error('ไม่พบหุ้นส่วน');
    return result;
  }
  const partner: Partner = { id: randomUUID(), ...fields, createdAt: Date.now() };
  await partners.insertOne({ ...partner });
  return partner;
}

export async function savePartnerTripShares(input: Record<string, unknown>, by: string) {
  const tripId = text(input.tripId, 120);
  const shares = Array.isArray(input.shares) ? input.shares : [];
  if (!tripId || !shares.length) throw new Error('ต้องระบุทริปและสัดส่วนหุ้นส่วน');
  const normalized = shares.map(item => { const row = item as { partnerId?: unknown; percent?: unknown }; return { partnerId: text(row.partnerId, 120), percent: Number(row.percent) }; }).filter(item => item.partnerId);
  if (normalized.some(item => !Number.isFinite(item.percent) || item.percent < 0 || item.percent > 100)) throw new Error('เปอร์เซ็นต์ต้องอยู่ระหว่าง 0–100%');
  const total = normalized.reduce((sum, item) => sum + item.percent, 0);
  if (total > 100.0001) throw new Error('เปอร์เซ็นต์รวมต้องไม่เกิน 100%');
  const collection = await col<PartnerTripOverride>('partnerTripOverrides');
  await collection.deleteMany({ tripId });
  const now = Date.now();
  await collection.insertMany(normalized.map(item => ({ tripId, partnerId: item.partnerId, percent: Math.round(item.percent * 100) / 100, updatedAt: now, updatedBy: by })));
  return { tripId, shares: normalized };
}

export async function deletePartner(id: string) {
  const [entries, transactions, partners] = await Promise.all([col<AccountEntry>('accountEntries'), col<PartnerTransaction>('partnerTransactions'), col<Partner>('partners')]);
  if (await entries.findOne({ $or: [{ paidByPartnerId: id }, { payeePartnerId: id }] }) || await transactions.findOne({ partnerId: id })) {
    throw new Error('หุ้นส่วนนี้มีรายการบัญชีอยู่ ลบไม่ได้ (แก้ไขข้อมูลแทนได้)');
  }
  const result = await partners.deleteOne({ id });
  if (!result.deletedCount) throw new Error('ไม่พบหุ้นส่วน');
}

export async function addReimbursement(input: Record<string, unknown>, by: string) {
  const partnerId = text(input.partnerId, 64);
  if (!await (await col<Partner>('partners')).findOne({ id: partnerId })) throw new Error('ไม่พบหุ้นส่วน');
  const transaction: PartnerTransaction = { id: randomUUID(), partnerId, kind: 'reimbursement', amountSatang: money(input.amount), date: isoDate(input.date), description: text(input.description, 300), createdAt: Date.now(), createdBy: by };
  await (await col<PartnerTransaction>('partnerTransactions')).insertOne({ ...transaction });
  return transaction;
}

export async function addPartnerPayout(input: Record<string, unknown>, by: string) {
  const partnerId = text(input.partnerId, 64);
  const tripId = text(input.tripId, 100);
  const amountSatang = money(input.amount);
  if (!partnerId || !await (await col<Partner>('partners')).findOne({ id: partnerId })) throw new Error('ไม่พบหุ้นส่วน');
  if (!tripId || !await (await col<TripRow>('trips')).findOne({ id: tripId, status: 'completed' })) throw new Error('เลือกได้เฉพาะทริปที่จบแล้ว');
  if (amountSatang <= 0) throw new Error('จำนวนเงินไม่ถูกต้อง');
  const transaction: PartnerTransaction = { id: randomUUID(), partnerId, tripId, kind: 'profit_payout', amountSatang, date: isoDate(input.date), description: text(input.description, 300), createdAt: Date.now(), createdBy: by };
  await (await col<PartnerTransaction>('partnerTransactions')).insertOne({ ...transaction });
  return transaction;
}

export async function deletePartnerTransaction(id: string) {
  const result = await (await col<PartnerTransaction>('partnerTransactions')).deleteOne({ id });
  if (!result.deletedCount) throw new Error('ไม่พบรายการ');
}

/** Everything the accounting screens need, in one read. */
export async function loadAccounting() {
  const db = await getMongoDb();
  const [categories, trips, orders, bookings, entries, partners, partnerTransactions] = await Promise.all([
    listCategories(),
    db.collection<TripRow>('trips').find({}, { projection: { _id: 0, id: 1, name: 1, departureDate: 1, durationDays: 1, status: 1, cost: 1 } }).toArray(),
    db.collection<OrderRow>('paymentOrders').find({}, { projection: { _id: 0, id: 1, bookingId: 1, userName: 1, createdAt: 1, tripId: 1, totalSatang: 1, paidSatang: 1, creditUsedSatang: 1, status: 1, reviewRequired: 1, autoCancelledAt: 1, autoCancelReason: 1 } }).toArray(),
    db.collection<BookingRow>('bookings').find({}, { projection: { _id: 0, id: 1, tripId: 1, status: 1, fullName: 1, seatLabel: 1, vanId: 1, seatId: 1, lineUserId: 1, adminPartnerId: 1, paymentOrderId: 1, paymentTotalSatang: 1, paymentExempt: 1 } }).toArray(),
    db.collection<AccountEntry>('accountEntries').find({}, { projection: { _id: 0 } }).sort({ date: -1, createdAt: -1 }).toArray(),
    db.collection<Partner>('partners').find({}, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray(),
    db.collection<PartnerTransaction>('partnerTransactions').find({}, { projection: { _id: 0 } }).sort({ date: -1, createdAt: -1 }).toArray(),
  ]);
  const vansForBookings = [...new Set(bookings.map(booking => booking.vanId).filter((id): id is string => !!id))].length
    ? await db.collection<{ id: string; vanNumber?: number; seats?: { id?: string; type?: string }[] }>('vans').find({ id: { $in: [...new Set(bookings.map(booking => booking.vanId).filter((id): id is string => !!id))] } }, { projection: { _id: 0, id: 1, vanNumber: 1, seats: 1 } }).toArray()
    : [];
  const seatTypeById = new Map(vansForBookings.flatMap(van => (van.seats || []).map(seat => [`${van.id}:${seat.id}`, seat.type || ''] as const)));
  const enrichedBookings = bookings.map(booking => ({ ...booking, seatType: seatTypeById.get(`${booking.vanId}:${booking.seatId}`) || '' }));
  const normalizedOrders = addBookingLedgerOrders(trips, orders, enrichedBookings);
  const orderIds = normalizedOrders.map(order => order.id);
  const bookingIds = normalizedOrders.map(order => order.bookingId).filter((id): id is string => !!id);
  const vanIds = [...new Set(enrichedBookings.map(booking => booking.vanId).filter((id): id is string => !!id))];
  const [receipts, manualPayments] = await Promise.all([
    db.collection<PaymentLineRow>('paymentReceipts').find({ orderId: { $in: orderIds }, paidAt: { $exists: true } }, { projection: { _id: 0, orderId: 1, amountSatang: 1, paidAt: 1 } }).toArray(),
    bookingIds.length ? db.collection<{ bookingId: string; amountSatang: number; paidAt: number }>('legacyPayments').find({ bookingId: { $in: bookingIds } }, { projection: { _id: 0, bookingId: 1, amountSatang: 1, paidAt: 1 } }).toArray() : [],
  ]);
  const paymentLines = new Map<string, PaymentLineRow[]>();
  for (const receipt of receipts) paymentLines.set(receipt.orderId, [...(paymentLines.get(receipt.orderId) || []), { ...receipt, source: 'slip' }]);
  const orderByBooking = new Map(normalizedOrders.filter(order => order.bookingId).map(order => [order.bookingId!, order.id]));
  for (const payment of manualPayments) { const orderId = orderByBooking.get(payment.bookingId); if (orderId) paymentLines.set(orderId, [...(paymentLines.get(orderId) || []), { orderId, amountSatang: payment.amountSatang, paidAt: payment.paidAt, source: 'manual' }]); }
  const vans = vanIds.length ? await db.collection<{ id: string; vanNumber?: number }>('vans').find({ id: { $in: vanIds } }, { projection: { _id: 0, id: 1, vanNumber: 1 } }).toArray() : [];
  const vanNumbers = new Map(vans.map(van => [van.id, van.vanNumber ?? null]));
  const bookingDetails = new Map(enrichedBookings.filter(booking => booking.id).map(booking => [booking.id!, { fullName: booking.fullName, seatLabel: booking.seatLabel, vanNumber: booking.vanId ? vanNumbers.get(booking.vanId) : null, bookingStatus: booking.status }]));
  const summary = summarizeAccounts({ trips, orders: await reconcileLegacyPayments(db, normalizedOrders), bookings: enrichedBookings, entries, partners, partnerTransactions, paymentLines, bookingDetails });
  const profiles = await db.collection<{ lineUserId?: string; lineUserName?: string; fullName?: string; nickname?: string }>('profiles')
    .find({ lineUserId: { $exists: true, $ne: '' } }, { projection: { _id: 0, lineUserId: 1, lineUserName: 1, fullName: 1, nickname: 1 } })
    .sort({ fullName: 1, nickname: 1 })
    .toArray();
  const adminAccounts = await db.collection<{ id: string; username: string; name: string; isBlocked?: boolean }>('admins')
    .find({ isBlocked: { $ne: true } }, { projection: { _id: 0, id: 1, username: 1, name: 1 } })
    .sort({ name: 1 })
    .toArray();
  return { categories, entries, partnerTransactions, profiles, adminAccounts, ...summary };
}

/** Small aggregate used by the accounting dashboard before detail tabs are opened. */
export async function loadAccountingOverview() {
  const db = await getMongoDb();
  const tripsCollection = db.collection<TripRow>('trips');
  const [tripCounts, orderTotals, entryTotals, tripOrderTotals, tripEntryTotals, partnerAdvances, partnerReimbursements] = await Promise.all([
    tripsCollection.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
    db.collection<OrderRow>('paymentOrders').aggregate([{ $group: { _id: null, paymentIncomeSatang: { $sum: { $cond: [{ $gt: ['$paidSatang', 0] }, '$paidSatang', 0] } }, outstandingSatang: { $sum: { $cond: [{ $and: [{ $not: ['$autoCancelledAt'] }, { $in: ['$status', ['deposit_paid', 'paid']] }, { $gt: ['$totalSatang', '$paidSatang'] }] }, { $subtract: ['$totalSatang', '$paidSatang'] }, 0] } } } }]).toArray(),
    db.collection<AccountEntry>('accountEntries').aggregate([{ $group: { _id: { type: '$type', trip: { $cond: [{ $ne: ['$tripId', null] }, 'trip', 'overhead'] } }, amountSatang: { $sum: '$amountSatang' } } }]).toArray(),
    db.collection<OrderRow>('paymentOrders').aggregate([{ $match: { paidSatang: { $gt: 0 } } }, { $group: { _id: '$tripId', incomeSatang: { $sum: '$paidSatang' } } }]).toArray(),
    db.collection<AccountEntry>('accountEntries').aggregate([{ $group: { _id: '$tripId', incomeSatang: { $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amountSatang', 0] } }, expenseSatang: { $sum: { $cond: [{ $eq: ['$type', 'expense'] }, '$amountSatang', 0] } } } }]).toArray(),
    db.collection<AccountEntry>('accountEntries').aggregate([{ $match: { type: 'expense', paidByPartnerId: { $exists: true, $ne: null } } }, { $group: { _id: '$paidByPartnerId', amountSatang: { $sum: '$amountSatang' } } }]).toArray(),
    db.collection<PartnerTransaction>('partnerTransactions').aggregate([{ $match: { kind: 'reimbursement' } }, { $group: { _id: '$partnerId', amountSatang: { $sum: '$amountSatang' } } }]).toArray(),
  ]);
  const count = (status: string) => Number(tripCounts.find(row => row._id === status)?.count || 0);
  const orders = orderTotals[0] || {};
  let paymentIncomeSatang = Number(orders.paymentIncomeSatang || 0);
  let outstandingSatang = Number(orders.outstandingSatang || 0);
  let otherIncomeSatang = 0, overheadIncomeSatang = 0, overheadExpenseSatang = 0, tripExpenseSatang = 0;
  for (const row of entryTotals) {
    if (row._id.type === 'income') { otherIncomeSatang += Number(row.amountSatang || 0); if (row._id.trip === 'overhead') overheadIncomeSatang += Number(row.amountSatang || 0); }
    else if (row._id.trip === 'trip') tripExpenseSatang += Number(row.amountSatang || 0);
    else overheadExpenseSatang += Number(row.amountSatang || 0);
  }
  const completed = new Set((await tripsCollection.find({ status: 'completed' }, { projection: { _id: 0, id: 1 } }).toArray()).map(trip => trip.id));
  const tripTotals = new Map<string, { income: number; expense: number }>();
  for (const row of tripOrderTotals) if (completed.has(String(row._id))) tripTotals.set(String(row._id), { income: Number(row.incomeSatang || 0), expense: 0 });
  for (const row of tripEntryTotals) if (completed.has(String(row._id))) { const current = tripTotals.get(String(row._id)) || { income: 0, expense: 0 }; current.income += Number(row.incomeSatang || 0); current.expense += Number(row.expenseSatang || 0); tripTotals.set(String(row._id), current); }
  const centralReserveSatang = [...tripTotals.values()].reduce((sum, row) => sum + Math.round(Math.max(0, row.income - row.expense) * 0.20), 0);
  const expenseSatang = tripExpenseSatang + overheadExpenseSatang;
  const incomeSatang = paymentIncomeSatang + otherIncomeSatang;
  const advanced = new Map(partnerAdvances.map(row => [String(row._id), Number(row.amountSatang || 0)]));
  for (const row of partnerReimbursements) advanced.set(String(row._id), (advanced.get(String(row._id)) || 0) - Number(row.amountSatang || 0));
  return { openTrips: Math.max(0, tripCounts.reduce((sum, row) => sum + Number(row.count || 0), 0) - count('completed')), closedTrips: count('completed'), incomeSatang, paymentIncomeSatang, otherIncomeSatang, expenseSatang, tripExpenseSatang, overheadExpenseSatang, profitSatang: incomeSatang - expenseSatang, outstandingSatang, owedToPartnersSatang: [...advanced.values()].reduce((sum, value) => sum + Math.max(0, value), 0), centralReserveSatang, centralFundSatang: centralReserveSatang + overheadIncomeSatang - overheadExpenseSatang };
}

/** Load only one page of completed trips for the partner distribution screen. */
export async function loadPartnerTripsPage(page = 1, pageSize = 15, status: 'all' | 'active' | 'completed' = 'completed') {
  const db = await getMongoDb();
  const safePage = Math.max(1, Math.floor(page));
  const safeSize = Math.min(20, Math.max(1, Math.floor(pageSize)));
  const tripsCollection = db.collection<TripRow>('trips');
  const tripFilter = status === 'completed' ? { status: 'completed' } : status === 'active' ? { status: 'active' } : {};
  const [total, trips] = await Promise.all([
    tripsCollection.countDocuments(tripFilter),
    tripsCollection.find(tripFilter, { projection: { _id: 0, id: 1, name: 1, departureDate: 1, durationDays: 1, status: 1, cost: 1, completedAt: 1 } }).sort({ completedAt: -1, departureDate: -1 }).skip((safePage - 1) * safeSize).limit(safeSize).toArray(),
  ]);
  const ids = trips.map(t => t.id);
  const [orders, bookings, entries, partners, partnerTransactions, partnerTripOverrides] = await Promise.all([
    db.collection<OrderRow>('paymentOrders').find({ tripId: { $in: ids } }, { projection: { _id: 0, id: 1, bookingId: 1, tripId: 1, totalSatang: 1, paidSatang: 1, creditUsedSatang: 1, status: 1, reviewRequired: 1, autoCancelledAt: 1 } }).toArray(),
    db.collection<BookingRow>('bookings').find({ tripId: { $in: ids }, status: 'approved' }, { projection: { _id: 0, tripId: 1, status: 1, lineUserId: 1, adminPartnerId: 1 } }).toArray(),
    db.collection<AccountEntry>('accountEntries').find({ tripId: { $in: ids } }, { projection: { _id: 0 } }).toArray(),
    db.collection<Partner>('partners').find({}, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray(),
    db.collection<PartnerTransaction>('partnerTransactions').find({}, { projection: { _id: 0 } }).toArray(),
    db.collection<PartnerTripOverride>('partnerTripOverrides').find({ tripId: { $in: ids } }, { projection: { _id: 0 } }).toArray(),
  ]);
  const summary = summarizeAccounts({ trips, orders: await reconcileLegacyPayments(db, orders), bookings, entries, partners, partnerTransactions, partnerTripOverrides });
  return { trips: summary.trips, total, page: safePage, pageSize: safeSize };
}

/** Paginated accounting entries; the legacy accounting payload remains unchanged. */
export async function loadAccountingEntriesPage(input: { type: EntryType; page?: number; pageSize?: number; tripId?: string; tripStatus?: 'all' | 'active' | 'completed'; categoryId?: string; q?: string }) {
  const db = await getMongoDb();
  const page = Math.max(1, Math.floor(input.page || 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize || 20)));
  const filter: Record<string, unknown> = { type: input.type };
  if (input.tripId === 'none') filter.tripId = null;
  else if (input.tripId && input.tripId !== 'all') filter.tripId = input.tripId;
  if (input.tripStatus && input.tripStatus !== 'all') {
    const trips = await db.collection<TripRow>('trips').find({ status: input.tripStatus }, { projection: { _id: 0, id: 1 } }).toArray();
    const tripIds = trips.map(trip => trip.id);
    filter.tripId = input.tripId === 'none' ? { $in: [] } : input.tripId && input.tripId !== 'all' ? (tripIds.includes(input.tripId) ? input.tripId : { $in: [] }) : { $in: tripIds };
  }
  if (input.categoryId && input.categoryId !== 'all') filter.categoryId = input.categoryId;
  const entriesCollection = db.collection<AccountEntry>('accountEntries');
  const allEntries = await entriesCollection.find(filter, { projection: { _id: 0 } }).sort({ date: -1, createdAt: -1 }).toArray();
  const query = (input.q || '').trim().toLocaleLowerCase('th');
  const entries = query
    ? await (async () => {
        const [categories, trips, partners] = await Promise.all([
          db.collection<AccountCategory>('accountCategories').find({}, { projection: { _id: 0, id: 1, name: 1 } }).toArray(),
          db.collection<TripRow>('trips').find({}, { projection: { _id: 0, id: 1, name: 1 } }).toArray(),
          db.collection<Partner>('partners').find({}, { projection: { _id: 0, id: 1, name: 1 } }).toArray(),
        ]);
        const categoryNames = new Map(categories.map(item => [item.id, item.name]));
        const tripNames = new Map(trips.map(item => [item.id, item.name]));
        const partnerNames = new Map(partners.map(item => [item.id, item.name]));
        return allEntries.filter(entry => [
          entry.description,
          categoryNames.get(entry.categoryId),
          tripNames.get(entry.tripId || ''),
          partnerNames.get(entry.paidByPartnerId || ''),
          partnerNames.get(entry.payeePartnerId || ''),
        ].filter(Boolean).join(' ').toLocaleLowerCase('th').includes(query));
      })()
    : allEntries;
  const total = entries.length;
  const pagedEntries = entries.slice((page - 1) * pageSize, page * pageSize);
  return { entries: pagedEntries, total, page, pageSize };
}

export async function loadTripAccountsPage(input: { page?: number; pageSize?: number; status?: string; onlyPaying?: boolean; q?: string }) {
  const db = await getMongoDb();
  const page = Math.max(1, Math.floor(input.page || 1));
  const pageSize = Math.min(20, Math.max(1, Math.floor(input.pageSize || 20)));
  const status = input.status === 'completed' || input.status === 'active' ? input.status : 'all';
  const filter: Record<string, unknown> = status === 'completed' ? { status: 'completed' } : status === 'active' ? { status: 'active' } : {};
  if (input.onlyPaying) {
    const payingOrders = await db.collection<OrderRow>('paymentOrders').find({ $or: [{ paidSatang: { $gt: 0 } }, { amountSatang: { $gt: 0 } }] }, { projection: { _id: 0, tripId: 1 } }).toArray();
    filter.id = { $in: [...new Set(payingOrders.map(order => order.tripId))] };
  }
  if (input.q?.trim()) filter.name = { $regex: input.q.trim(), $options: 'i' };
  const tripsCollection = db.collection<TripRow>('trips');
  const [total, trips, partners] = await Promise.all([
    tripsCollection.countDocuments(filter),
    tripsCollection.find(filter, { projection: { _id: 0, id: 1, name: 1, departureDate: 1, durationDays: 1, status: 1, cost: 1 } }).sort({ departureDate: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray(),
    db.collection<Partner>('partners').find({}, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray(),
  ]);
  const ids = trips.map(t => t.id);
  const [orders, bookings, entries, partnerTransactions, vans] = await Promise.all([
    db.collection<OrderRow>('paymentOrders').find({ tripId: { $in: ids } }, { projection: { _id: 0, id: 1, bookingId: 1, userName: 1, createdAt: 1, tripId: 1, totalSatang: 1, paidSatang: 1, creditUsedSatang: 1, status: 1, reviewRequired: 1, autoCancelledAt: 1, autoCancelReason: 1 } }).toArray(),
    db.collection<BookingRow>('bookings').find({ tripId: { $in: ids } }, { projection: { _id: 0, id: 1, tripId: 1, status: 1, fullName: 1, seatLabel: 1, vanId: 1, seatId: 1, lineUserId: 1, adminPartnerId: 1, paymentOrderId: 1, paymentTotalSatang: 1, paymentExempt: 1 } }).toArray(),
    db.collection<AccountEntry>('accountEntries').find({ tripId: { $in: ids } }, { projection: { _id: 0 } }).toArray(),
    db.collection<PartnerTransaction>('partnerTransactions').find({}, { projection: { _id: 0 } }).toArray(),
    db.collection<{ id: string; vanNumber?: number; seats?: { id?: string; type?: string }[] }>('vans').find({ tripId: { $in: ids } }, { projection: { _id: 0, id: 1, vanNumber: 1, seats: 1 } }).toArray(),
  ]);
  const seatTypeById = new Map(vans.flatMap(van => (van.seats || []).map(seat => [`${van.id}:${seat.id}`, seat.type || ''] as const)));
  const enrichedBookings = bookings.map(booking => ({ ...booking, seatType: seatTypeById.get(`${booking.vanId}:${booking.seatId}`) || '' }));
  // Match the Payments tab: only booking-backed balances are customer debt;
  // abandoned payment checkouts without a booking are not included here.
  const normalizedOrders = addBookingLedgerOrders(trips, orders, enrichedBookings).filter(order => !!order.bookingId);
  const orderIds = normalizedOrders.map(order => order.id);
  const bookingIds = normalizedOrders.map(order => order.bookingId).filter((id): id is string => !!id);
  const [receipts, manualPayments] = await Promise.all([
    db.collection<PaymentLineRow>('paymentReceipts').find({ orderId: { $in: orderIds }, paidAt: { $exists: true } }, { projection: { _id: 0, orderId: 1, amountSatang: 1, paidAt: 1 } }).toArray(),
    bookingIds.length ? db.collection<{ bookingId: string; amountSatang: number; paidAt: number }>('legacyPayments').find({ bookingId: { $in: bookingIds } }, { projection: { _id: 0, bookingId: 1, amountSatang: 1, paidAt: 1 } }).toArray() : [],
  ]);
  const paymentLines = new Map<string, PaymentLineRow[]>();
  for (const receipt of receipts) paymentLines.set(receipt.orderId, [...(paymentLines.get(receipt.orderId) || []), { ...receipt, source: 'slip' }]);
  const orderByBooking = new Map(normalizedOrders.filter(order => order.bookingId).map(order => [order.bookingId!, order.id]));
  for (const payment of manualPayments) {
    const orderId = orderByBooking.get(payment.bookingId);
    if (orderId) paymentLines.set(orderId, [...(paymentLines.get(orderId) || []), { orderId, amountSatang: payment.amountSatang, paidAt: payment.paidAt, source: 'manual' }]);
  }
  const vanNumbers = new Map(vans.map(van => [van.id, van.vanNumber ?? null]));
  const bookingDetails = new Map(enrichedBookings.filter(booking => booking.id).map(booking => [booking.id!, { fullName: booking.fullName, seatLabel: booking.seatLabel, vanNumber: booking.vanId ? vanNumbers.get(booking.vanId) : null, bookingStatus: booking.status }]));
  const summary = summarizeAccounts({ trips, orders: await reconcileLegacyPayments(db, normalizedOrders), bookings: enrichedBookings, entries, partners, partnerTransactions, paymentLines, bookingDetails });
  return { trips: summary.trips, total, page, pageSize };
}
