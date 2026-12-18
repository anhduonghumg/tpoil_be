import { InputRemovalController } from './input-removal'
import { ValidationPipe, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import type { Request, Response, NextFunction } from 'express'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { RedisSerialExecutor } from 'src/infra/queue/redis-serial-executor'
import { QUEUE_CONN } from 'src/infra/queue/queue.tokens'
import { DraftController, InputDrafts } from './input-drafts'
import { InputController } from './input.controller'
import { InputSync } from './input-sync'
import { MisaInput } from './misa-input'

describe('Kho hóa đơn đầu vào • quyền truy cập', () => {
    let app: INestApplication<import('node:http').Server>
    let permissions: string[] | null = null
    const enqueue = jest.fn().mockResolvedValue({ state: 'QUEUED' })
    const discover = jest.fn().mockResolvedValue({ secureToken: 'sealed', subscriber: 'sub', orgs: [{ name: 'Test', id: 'test' }] })
    const id = 'fd186041-6ea1-41ca-a458-375c401aa0ab'
    beforeAll(async () => {
        const mod = await Test.createTestingModule({
            controllers: [InputRemovalController, InputController, DraftController],
            providers: [
                { provide: InputDrafts, useValue: { save: jest.fn().mockResolvedValue({ id: 'test' }) } },
                {
                    provide: PrismaService,
                    useValue: {
                        inputInvoiceConnection: { findMany: () => [] },
                        legalEntity: { findUniqueOrThrow: () => ({ id, party: { taxCode: null } }), findMany: () => [] },
                    },
                },
                { provide: InputSync, useValue: { enqueue } },
                { provide: MisaInput, useValue: { discover } },
                { provide: QUEUE_CONN, useValue: { set: jest.fn() } },
                { provide: RedisSerialExecutor, useValue: {} },
            ],
        }).compile()
        app = mod.createNestApplication()
        app.use((req: Request, _res: Response, next: NextFunction) => {
            Object.assign(req, { isAuthenticated: () => permissions !== null, session: { auth: { userId: 'test', permissions } } })
            next()
        })
        app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }))
        await app.init()
    })
    it('requires both purchase write and input access to create drafts', async () => {
        for (const p of [
            ['purchases.view', 'purchases.update'],
            ['purchases.input.view', 'purchases.view'],
            ['purchases.input.sync', 'purchases.update'],
        ]) {
            permissions = p
            await request(app.getHttpServer())
                .post('/input-invoices/' + id + '/draft')
                .send({ orderId: id, version: 't' })
                .expect(403)
        }
        permissions = ['purchases.view', 'purchases.update', 'purchases.input.view']
        await request(app.getHttpServer())
            .post('/input-invoices/' + id + '/draft')
            .send({ orderId: id, version: 't' })
            .expect(201)
    })
    it('denies local deletion to sync operators and requires explicit scope and confirmation', async () => {
        const route = '/input-invoices/' + id + '/removal/'
        permissions = ['purchases.input.sync', 'purchases.update']
        for (const path of ['preview', 'confirm'])
            await request(app.getHttpServer())
                .post(route + path)
                .send({})
                .expect(403)
        permissions = ['system.rbac.admin']
        await request(app.getHttpServer())
            .post(route + 'preview')
            .send({ environment: 'PRODUCTION' })
            .expect(400)
        await request(app.getHttpServer())
            .post(route + 'confirm')
            .send({ environment: 'PRODUCTION', mode: 'all' })
            .expect(400)
    })
    afterAll(async () => {
        await app.close()
    })
    it('requires authentication and a dedicated permission', async () => {
        permissions = null
        await request(app.getHttpServer()).get('/input-invoices/connections').expect(401)
        permissions = ['purchases.view']
        await request(app.getHttpServer()).get('/input-invoices/connections').expect(403)
    })
    it('keeps connections and sync restricted for readers', async () => {
        permissions = ['purchases.input.view']
        await request(app.getHttpServer()).get('/input-invoices/connections').expect(200)
        await request(app.getHttpServer())
            .post('/input-invoices/' + id + '/sync')
            .send({})
            .expect(403)
        await request(app.getHttpServer()).post('/input-invoices/discover').send({}).expect(403)
        await request(app.getHttpServer())
            .get('/input-invoices/' + id + '/suggestions')
            .expect(403)
        expect(enqueue).not.toHaveBeenCalled()
    })
    it('lets operators sync but not change configuration', async () => {
        permissions = ['purchases.input.sync']
        await request(app.getHttpServer())
            .post('/input-invoices/' + id + '/sync')
            .send({})
            .expect(201)
        await request(app.getHttpServer())
            .post('/input-invoices/' + id + '/automatic')
            .send({ automatic: true })
            .expect(403)
    })
    it('does not allow a sync operator to switch environments', async () => {
        permissions = ['purchases.input.sync']
        await request(app.getHttpServer())
            .post('/input-invoices/' + id + '/activate')
            .send({ environment: 'PRODUCTION' })
            .expect(403)
    })
    it('rejects automatic scheduling when activating a test connection', async () => {
        permissions = ['system.rbac.admin']
        await request(app.getHttpServer())
            .post('/input-invoices/' + id + '/activate')
            .send({ environment: 'TEST', automatic: true })
            .expect(400)
    })
    it('only returns a ticket and organizations after admin authentication', async () => {
        permissions = ['system.rbac.admin']
        const form = { environment: 'PRODUCTION', entityId: id, username: 'test', password: 'fake', clientId: 'fake-client' }
        await request(app.getHttpServer()).post('/input-invoices/discover').send(form).expect(400)
        const response = await request(app.getHttpServer())
            .post('/input-invoices/discover')
            .send({ ...form, taxCode: '1234567890' })
            .expect(201)
        expect(Object.keys(response.body as Record<string, unknown>).sort()).toEqual(['orgs', 'ticket'])
        expect(discover).toHaveBeenCalledTimes(1)
        await request(app.getHttpServer())
            .post('/input-invoices/discover')
            .send({ ...form, environment: 'TEST', taxCode: '9999999999' })
            .expect(201)
        expect(discover).toHaveBeenLastCalledWith('fake-client', '9999999999', 'test', 'fake')
        await request(app.getHttpServer())
            .post('/input-invoices/discover')
            .send({ ...form, environment: 'unknown', taxCode: '9999999999' })
            .expect(400)
        expect(discover).toHaveBeenCalledTimes(2)
    })
})
