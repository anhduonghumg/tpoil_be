import { BadRequestException, ConflictException, ForbiddenException, ValidationPipe } from '@nestjs/common'
import { GUARDS_METADATA } from '@nestjs/common/constants'
import { plainToInstance } from 'class-transformer'
import { validate } from 'class-validator'
import * as bcrypt from 'bcrypt'
import type { PinoLogger } from 'nestjs-pino'
import type { PrismaService } from 'src/infra/prisma/prisma.service'
import type { RbacService } from '../rbac/rbac.service'
import { AuthController } from './auth.controller'
import { AuthService } from './auth.service'
import { ChangePasswordDto, UpdateProfileDto } from './dto/profile.dto'
import { LoggedInGuard } from './guards/logged-in.guard'

describe('self-service profile', () => {
    const oldPassword = ' old password '
    const oldHash = bcrypt.hashSync(oldPassword, 4)
    const logger = { setContext: jest.fn() } as unknown as PinoLogger
    function setup() {
        const prisma = {
            user: {
                findUnique: jest.fn().mockResolvedValue({ password: oldHash, isActive: true }),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
        }
        const service = new AuthService(prisma as unknown as PrismaService, {} as RbacService, logger)
        return { service, prisma }
    }

    it('requires an authenticated session for both self-service routes', () => {
        for (const name of ['updateProfile', 'changePassword']) {
            const handler = Object.getOwnPropertyDescriptor(AuthController.prototype, name)?.value as object
            expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(LoggedInGuard)
        }
    })

    it('updates only the logged-in user name and returns safe profile fields', async () => {
        const { service, prisma } = setup()
        prisma.user.findUnique.mockResolvedValue({ id: 'self', name: 'New name', email: 'user@example.com', isActive: true } as never)
        expect(await service.updateProfile('self', ' New name ')).toMatchObject({ id: 'self', name: 'New name' })
        expect(prisma.user.updateMany).toHaveBeenCalledWith({ where: { id: 'self', isActive: true }, data: { name: 'New name' } })
        expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'self' }, select: { id: true, email: true, name: true, isActive: true } })
    })

    it('ignores supplied account IDs and privileged fields in the profile payload', async () => {
        const dto = await new ValidationPipe({ transform: true, whitelist: true }).transform(
            { name: ' New name ', id: 'other-user', isActive: true, password: 'injected', email: 'other@example.com' },
            { type: 'body', metatype: UpdateProfileDto },
        ) as UpdateProfileDto
        expect(dto).toEqual({ name: 'New name' })
        const { service } = setup()
        const update = jest.spyOn(service, 'updateProfile').mockResolvedValue({ id: 'self' } as never)
        const change = jest.spyOn(service, 'changePassword').mockResolvedValue({ ok: true })
        const audit = jest.spyOn(service, 'auditAuth').mockResolvedValue()
        const controller = new AuthController(service, logger)
        await controller.updateProfile({ user: { id: 'self' } }, dto)
        await controller.changePassword({ user: { id: 'self' } }, Object.assign(new ChangePasswordDto(), { currentPassword: 'current', newPassword: 'new password', id: 'other-user' }))
        expect(update).toHaveBeenCalledWith('self', 'New name')
        expect(change).toHaveBeenCalledWith('self', 'current', 'new password')
        expect(audit).toHaveBeenCalledWith('PASSWORD_CHANGE', expect.objectContaining({ userId: 'self' }))
    })

    it('verifies the old password, hashes the new one, and preserves intentional spaces', async () => {
        const { service, prisma } = setup()
        expect(await service.changePassword('self', oldPassword, ' new password ')).toEqual({ ok: true })
        const update = prisma.user.updateMany.mock.calls[0][0] as { where: unknown; data: { password: string } }
        expect(update.where).toEqual({ id: 'self', isActive: true, password: oldHash })
        expect(update.data.password).not.toBe(' new password ')
        expect(await bcrypt.compare(' new password ', update.data.password)).toBe(true)
        expect(await bcrypt.compare(oldPassword, update.data.password)).toBe(false)
    })

    it('rejects the wrong current password without writing or expiring the login session', async () => {
        const { service, prisma } = setup()
        await expect(service.changePassword('self', 'incorrect', 'new password')).rejects.toBeInstanceOf(BadRequestException)
        expect(prisma.user.updateMany).not.toHaveBeenCalled()
    })

    it('rejects reusing the same password', async () => {
        const { service, prisma } = setup()
        await expect(service.changePassword('self', oldPassword, oldPassword)).rejects.toBeInstanceOf(BadRequestException)
        expect(prisma.user.updateMany).not.toHaveBeenCalled()
    })

    it('rejects inactive accounts and concurrent password changes', async () => {
        const { service, prisma } = setup()
        prisma.user.findUnique.mockResolvedValueOnce({ isActive: false, password: oldHash })
        await expect(service.changePassword('self', oldPassword, 'new password')).rejects.toBeInstanceOf(ForbiddenException)
        expect(prisma.user.updateMany).not.toHaveBeenCalled()
        prisma.user.updateMany.mockResolvedValue({ count: 0 })
        await expect(service.changePassword('self', oldPassword, 'new password')).rejects.toBeInstanceOf(ConflictException)
        await expect(service.updateProfile('self', 'New name')).rejects.toBeInstanceOf(ForbiddenException)
    })

    it('validates blank names and short or overlong UTF-8 passwords', async () => {
        expect(await validate(plainToInstance(UpdateProfileDto, { name: '   ' }))).not.toHaveLength(0)
        expect(await validate(plainToInstance(ChangePasswordDto, { currentPassword: oldPassword, newPassword: 'short' }))).not.toHaveLength(0)
        expect(await validate(plainToInstance(ChangePasswordDto, { currentPassword: oldPassword, newPassword: 'đ'.repeat(37) }))).not.toHaveLength(0)
        expect(await validate(plainToInstance(ChangePasswordDto, { currentPassword: oldPassword, newPassword: 'valid new password' }))).toHaveLength(0)
    })
})
