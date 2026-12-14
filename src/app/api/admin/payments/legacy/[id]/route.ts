import { randomUUID } from 'node:crypto';
import { adminWith, forbidden } from '@/lib/adminAuth';
import { recordAudit } from '@/lib/audit';
import { updateLegacyPayment } from '@/lib/legacyPayments';
import { deleteFromR2, uploadToR2 } from '@/lib/r2';

export const dynamic = 'force-dynamic';

function extension(type: string) {
  return type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
}

async function change(request: Request, context: { params: Promise<{ id: string }> }, remove: boolean) {
  const admin = await adminWith(['payments']);
  if (!admin) return forbidden('ไม่มีสิทธิ์แก้ไขการชำระเงิน');
  const { id } = await context.params;
  let body: { amountBaht?: unknown; paidAt?: unknown; method?: unknown; note?: unknown; receiptKey?: string; receiptContentType?: string } = {};
  let uploadedReceiptKey: string | undefined;
  if (!remove && request.headers.get('content-type')?.includes('multipart/form-data')) {
    const form = await request.formData();
    const file = form.get('receipt');
    if (file instanceof File && file.size > 0) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 5_000_000) throw new Error('แนบสลิป JPG, PNG หรือ WebP ขนาดไม่เกิน 5 MB');
      uploadedReceiptKey = `payment-slips/manual/edited/${id}/${randomUUID()}.${extension(file.type)}`;
      await uploadToR2(uploadedReceiptKey, Buffer.from(await file.arrayBuffer()), file.type);
      body.receiptKey = uploadedReceiptKey;
      body.receiptContentType = file.type;
    }
    body.amountBaht = form.get('amountBaht');
    body.paidAt = form.get('paidAt');
    body.method = form.get('method');
    body.note = form.get('note');
  } else if (!remove) {
    body = await request.json();
  }
  try {
    const result = await updateLegacyPayment(id, body, admin.name || admin.username, remove);
    if (result.previousReceiptKey && result.previousReceiptKey !== result.receiptKey) {
      try { await deleteFromR2(result.previousReceiptKey); } catch (error) { console.warn('[legacy-payments:receipt-delete]', error); }
    }
    await recordAudit(admin, { action: remove ? 'delete' : 'update', resource: 'legacy-payment', resourceId: id, request, summary: `${remove ? 'ลบ' : 'แก้ไข'}รายการชำระเดิม ${id}` });
    return Response.json({ success: true, ...result });
  } catch (error) {
    if (uploadedReceiptKey) {
      try { await deleteFromR2(uploadedReceiptKey); } catch (cleanupError) { console.warn('[legacy-payments:receipt-cleanup]', cleanupError); }
    }
    throw error;
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try { return await change(request, context, false); }
  catch (error) { return Response.json({ success: false, error: error instanceof Error ? error.message : 'แก้ไขไม่สำเร็จ' }, { status: 400 }); }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try { return await change(request, context, true); }
  catch (error) { return Response.json({ success: false, error: error instanceof Error ? error.message : 'ลบไม่สำเร็จ' }, { status: 400 }); }
}
