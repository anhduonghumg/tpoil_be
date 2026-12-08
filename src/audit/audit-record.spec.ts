import { of, lastValueFrom } from 'rxjs'
import { Reflector } from '@nestjs/core'
import { diffAudit, formatAuditValue, fromLegacyAudit, recordAudit, summarizeAudit } from './audit-record'
import { AuditInterceptor } from './audit.interceptor'
import { AUDIT_ACTION_KEY, AUDIT_ENTITY_KEY } from './audit.decorator'

describe('Nhật ký hệ thống – định dạng & so sánh', () => {
    it('định dạng tiền, ngày, trạng thái, có/không', () => {
        expect(formatAuditValue({ label: '', type: 'money' }, '500000000')).toBe('500.000.000 đ')
        expect(formatAuditValue({ label: '', type: 'date' }, new Date('2026-11-15T20:00:00Z'))).toBe('16/11/2026') // giờ VN
        expect(formatAuditValue({ label: '', type: 'enum', options: { Active: 'Đang giao dịch' } }, 'Active')).toBe('Đang giao dịch')
        expect(formatAuditValue({ label: '', type: 'bool' }, false)).toBe('Không')
        expect(formatAuditValue({ label: '' }, '')).toBeNull()
    })

    it('chỉ so các trường có nhãn, bỏ trường kỹ thuật', () => {
        const before = { id: 'x', updatedAt: new Date(1), name: 'Công ty A', creditLimit: 500_000_000, status: 'Active' }
        const after = { id: 'x', updatedAt: new Date(2), name: 'Công ty A', creditLimit: 800_000_000, status: 'Blacklisted' }
        expect(diffAudit('CUSTOMER', before, after)).toEqual([
            { field: 'status', label: 'Trạng thái', from: 'Đang giao dịch', to: 'Danh sách đen' },
            { field: 'creditLimit', label: 'Hạn mức nợ', from: '500.000.000 đ', to: '800.000.000 đ' },
        ])
    })

    it('trường danh sách ghi phần thêm / bớt', () => {
        const changes = diffAudit('ROLE', { permissions: ['Xem đơn', 'Sửa đơn'] }, { permissions: ['Xem đơn', 'Duyệt đơn'] })
        expect(changes).toEqual([{ field: 'permissions', label: 'Quyền', added: ['Duyệt đơn'], removed: ['Sửa đơn'] }])
        expect(summarizeAudit('SET_PERMISSIONS', changes)).toBe('Quyền: +Duyệt đơn, −Sửa đơn')
    })

    it('tóm tắt tối đa 2 thay đổi, còn lại gộp', () => {
        const changes = diffAudit('CUSTOMER', { name: 'A', taxCode: '1', contactPhone: '9', note: 'x' }, { name: 'B', taxCode: '2', contactPhone: '8', note: 'y' })
        expect(summarizeAudit('UPDATE', changes)).toBe('Tên: A → B · Mã số thuế: 1 → 2 · +2 thay đổi')
        expect(summarizeAudit('DELETE', changes)).toBeNull()
    })

    it('chuyển lời gọi kiểu cũ: đối tượng theo hành động, tóm tắt số tiền + lý do', async () => {
        const create = jest.fn().mockResolvedValue({})
        await recordAudit(
            { auditLog: { create } },
            fromLegacyAudit({ data: { moduleCode: 'BANKING', action: 'PAYMENT_REQUEST_CANCELLED', entityId: 'r1', userId: null, before: { amountVnd: '1200000' }, after: { reason: 'Trùng' } } }),
        )
        const data = create.mock.calls[0][0].data
        expect(data.entityType).toBe('PAYMENT_REQUEST')
        expect(data.summary).toBe('1.200.000 đ · Lý do: Trùng')
    })
})

describe('AuditInterceptor – quy tắc ghi', () => {
    const customer = { code: 'KH01', name: 'Công ty A', status: 'Active', creditLimit: 1, bankAccounts: [] as string[] }

    function setup(opts: { method: string; params?: Record<string, string>; before: unknown; after: unknown; result?: unknown; action?: string }) {
        const create = jest.fn().mockResolvedValue({})
        const findUnique = jest.fn().mockResolvedValueOnce(opts.before).mockResolvedValueOnce(opts.after)
        const prisma = { auditLog: { create }, party: { findUnique } }
        const reflector = {
            get: (key: string) => (key === AUDIT_ACTION_KEY ? opts.action : undefined),
            getAllAndOverride: (key: string) => (key === AUDIT_ENTITY_KEY ? 'CUSTOMER' : undefined),
        } as unknown as Reflector
        const req = { method: opts.method, params: opts.params ?? {}, user: { id: '0190d000-0000-7000-8000-000000000001' }, headers: {}, body: {} }
        const ctx = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ statusCode: 200 }) }), getHandler: () => null, getClass: () => null }
        const run = () => lastValueFrom(new AuditInterceptor(prisma as never, reflector).intercept(ctx as never, { handle: () => of(opts.result ?? { ok: true }) }))
        return { run, create }
    }
    // Loader của CUSTOMER đọc party kèm quan hệ; mock trả object phẳng là đủ.
    const withRel = (o: object | null) => (o ? { ...o, group: null, salesOwnerEmp: null, accountingOwnerEmp: null, bankAccounts: [] } : null)

    it('sửa có thay đổi → ghi UPDATE kèm thay đổi', async () => {
        const t = setup({ method: 'PATCH', params: { id: 'p1' }, before: withRel(customer), after: withRel({ ...customer, creditLimit: 2 }) })
        await t.run()
        expect(t.create.mock.calls[0][0].data).toMatchObject({ action: 'UPDATE', entityType: 'CUSTOMER', entityCode: 'KH01', summary: 'Hạn mức nợ: 1 đ → 2 đ' })
    })

    it('bấm lưu không đổi gì → không ghi', async () => {
        const t = setup({ method: 'PATCH', params: { id: 'p1' }, before: withRel(customer), after: withRel(customer) })
        await t.run()
        expect(t.create).not.toHaveBeenCalled()
    })

    it('DELETE route con (xóa tài khoản NH) mà khách hàng vẫn còn → ghi là Sửa, không phải Xóa khách hàng', async () => {
        const t = setup({ method: 'DELETE', params: { id: 'p1' }, before: { ...withRel(customer)!, bankAccounts: [{ bankName: 'VCB', accountNo: '1', accountName: 'A' }] }, after: withRel(customer) })
        await t.run()
        const data = t.create.mock.calls[0][0].data
        expect(data.action).toBe('UPDATE')
        expect(data.changes[0]).toMatchObject({ label: 'Tài khoản ngân hàng', removed: ['VCB 1 (A)'] })
    })

    it('xóa mềm (deletedAt) → ghi Xóa', async () => {
        const t = setup({ method: 'DELETE', params: { id: 'p1' }, before: withRel(customer), after: { ...withRel(customer)!, deletedAt: new Date() } })
        await t.run()
        expect(t.create.mock.calls[0][0].data.action).toBe('DELETE')
    })

    it('POST không trả về bản ghi (VD gửi email) → không ghi', async () => {
        const t = setup({ method: 'POST', before: null, after: null, result: { sent: true } })
        await t.run()
        expect(t.create).not.toHaveBeenCalled()
    })

    it('@AuditAction("SKIP") → bỏ qua', async () => {
        const t = setup({ method: 'POST', before: null, after: withRel(customer), result: { id: 'p1' }, action: 'SKIP' })
        await t.run()
        expect(t.create).not.toHaveBeenCalled()
    })
})
