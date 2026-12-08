import { INestApplication, ValidationPipe } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { AuditInterceptor } from 'src/audit/audit.interceptor'
import { CustomerImportController } from './customer-import.controller'
import { CustomerImportService } from './customer-import.service'

describe('Customer import HTTP contract', () => {
    let app: INestApplication
    const service = {
        inspect: jest.fn().mockReturnValue({ columns: [] }),
        preview: jest.fn().mockResolvedValue({ rows: [], total: 0, errorCount: 0 }),
        import: jest.fn().mockResolvedValue({ imported: 1 }),
        template: jest.fn().mockResolvedValue(Buffer.from('template')),
    }

    beforeAll(async () => {
        const module = await Test.createTestingModule({
            controllers: [CustomerImportController],
            providers: [{ provide: CustomerImportService, useValue: service }],
        }).overrideInterceptor(AuditInterceptor).useValue({ intercept: (_ctx, next) => next.handle() }).compile()
        app = module.createNestApplication()
        app.use((req, _res, next) => {
            req.isAuthenticated = () => true
            req.session = { auth: { permissions: (req.headers['x-test-permissions'] ?? '').split(',') } }
            next()
        })
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }))
        await app.init()
    })
    afterAll(() => app.close())
    beforeEach(() => jest.clearAllMocks())

    it('protects template, preview and import with the create permission', async () => {
        await request(app.getHttpServer()).get('/customers/import/template?kind=CUSTOMER').expect(403)
        await request(app.getHttpServer()).post('/customers/import/preview').field('kind', 'CUSTOMER').attach('file', Buffer.from('data'), 'test.xlsx').expect(403)
        await request(app.getHttpServer()).post('/customers/import').field('kind', 'CUSTOMER').attach('file', Buffer.from('data'), 'test.xlsx').expect(403)
        expect(service.import).not.toHaveBeenCalled()
    })

    it('downloads the appropriate template and allows system admins', async () => {
        const response = await request(app.getHttpServer()).get('/customers/import/template?kind=SUPPLIER').set('x-test-permissions', 'system.rbac.admin').expect(200)
        expect(response.headers['content-disposition']).toContain('nha-cung-cap-mau.xlsx')
        expect(service.template).toHaveBeenCalledWith('SUPPLIER')
    })

    it('validates kind and file presence/type/size before invoking the service', async () => {
        for (const kind of ['UNKNOWN', '']) {
            await request(app.getHttpServer()).post('/customers/import/preview').set('x-test-permissions', 'customers.create').field('kind', kind).attach('file', Buffer.from('data'), 'test.xlsx').expect(400)
        }
        await request(app.getHttpServer()).post('/customers/import/preview').set('x-test-permissions', 'customers.create').field('kind', 'CUSTOMER').expect(400)
        await request(app.getHttpServer()).post('/customers/import/preview').set('x-test-permissions', 'customers.create').field('kind', 'CUSTOMER').attach('file', Buffer.from('data'), 'test.csv').expect(400)
        await request(app.getHttpServer()).post('/customers/import/preview').set('x-test-permissions', 'customers.create').field('kind', 'CUSTOMER').attach('file', Buffer.alloc(5 * 1024 * 1024 + 1), 'test.xlsx').expect(413)
        expect(service.preview).not.toHaveBeenCalled()
    })

    it('passes the original file and screen kind to preview and to the atomic importer', async () => {
        const buffer = Buffer.from('test-data')
        await request(app.getHttpServer()).post('/customers/import/preview').set('x-test-permissions', 'customers.create').field('kind', 'CUSTOMER').attach('file', buffer, 'test.xlsx').expect(201)
        expect(service.preview).toHaveBeenCalledWith(buffer, 'CUSTOMER', {})
        const response = await request(app.getHttpServer()).post('/customers/import').set('x-test-permissions', 'customers.create').field('kind', 'SUPPLIER').attach('file', buffer, 'test.xls').expect(201)
        expect(service.import).toHaveBeenCalledWith(buffer, 'SUPPLIER', {})
        expect(response.body.data.imported).toBe(1)
    })

    it('passes the sheet, header row and column mapping chosen by the user', async () => {
        const buffer = Buffer.from('test-data')
        await request(app.getHttpServer()).post('/customers/import/inspect').set('x-test-permissions', 'customers.create').field('sheet', 'KH').field('headerRow', '3').attach('file', buffer, 'test.xlsx').expect(201)
        expect(service.inspect).toHaveBeenCalledWith(buffer, { sheet: 'KH', headerRow: 3 })
        await request(app.getHttpServer()).post('/customers/import').set('x-test-permissions', 'customers.create').field('kind', 'CUSTOMER').field('sheet', 'KH').field('headerRow', '3').field('mapping', JSON.stringify({ name: 2, code: null })).attach('file', buffer, 'test.xlsx').expect(201)
        expect(service.import).toHaveBeenCalledWith(buffer, 'CUSTOMER', { sheet: 'KH', headerRow: 3, mapping: { name: 2, code: null } })
        for (const mapping of ['not-json', '[1]', '{"name":"B"}']) {
            await request(app.getHttpServer()).post('/customers/import/preview').set('x-test-permissions', 'customers.create').field('kind', 'CUSTOMER').field('mapping', mapping).attach('file', buffer, 'test.xlsx').expect(400)
        }
    })
})
