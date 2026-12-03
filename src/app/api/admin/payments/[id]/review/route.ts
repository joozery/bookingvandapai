import { adminWith, forbidden } from '@/lib/adminAuth';
import { recordAudit } from '@/lib/audit';
import { checkPaymentOrigin, paymentError } from '@/lib/paymentAuth';
import { confirmReviewPayment } from '@/lib/adminPayments';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const admin = await adminWith(['payments']);
    if (!admin) return forbidden('ไม่มีสิทธิ์ยืนยันยอดการชำระเงิน');
    checkPaymentOrigin(request);
    const { id } = await context.params;
    const body = await request.json().catch(() => ({}));
    const result = await confirmReviewPayment(id, body.note, admin.name || admin.username);
    await recordAudit(admin, {
      action: 'update', resource: 'payment', resourceId: id, request,
      summary: `ยืนยันยอดชำระเงินที่รอตรวจสอบ ${result.order.userName || ''} ทริป ${result.order.tripName} จำนวน ${(result.receipt.amountSatang / 100).toLocaleString('th-TH')} บาท (${result.note})`,
      before: { status: result.order.status === 'paid' || result.order.status === 'deposit_paid' ? 'review' : result.order.status, paidSatang: result.order.paidSatang - (result.receipt.applied ? 0 : result.receipt.amountSatang), reviewRequired: true },
      after: { status: result.order.status, paidSatang: result.order.paidSatang, reviewRequired: false, transactionKey: result.receipt.transactionKey, note: result.note },
    });
    return Response.json({ success: true, status: result.order.status, paidSatang: result.order.paidSatang, totalSatang: result.order.totalSatang });
  } catch (error) {
    return paymentError(error);
  }
}
