import { isEmail, registerDecorator, ValidationOptions } from 'class-validator'

/**
 * Một đối tác có thể có nhiều email trong cùng một ô (VD "a@x.com; b@y.com").
 * Lưu thống nhất ngăn bằng "; " để hiển thị, gửi thư và đẩy hóa đơn dùng chung.
 */
export const splitEmails = (value: string | null | undefined) => (value ?? '').split(/[;,\s]+/).map(item => item.trim()).filter(Boolean)

/** Chuẩn hóa ô email: bỏ khoảng trắng thừa, bỏ trùng (không phân biệt hoa thường), nối bằng "; ". */
export function normalizeEmailList(value: string | null | undefined) {
    const seen = new Set<string>()
    return splitEmails(value).filter(email => !seen.has(email.toLowerCase()) && seen.add(email.toLowerCase())).join('; ')
}

/** Địa chỉ sai đầu tiên trong ô email; null = mọi địa chỉ đều hợp lệ. */
export const invalidEmailIn = (value: string | null | undefined) => splitEmails(value).find(email => !isEmail(email)) ?? null

export function IsEmailList(options?: ValidationOptions) {
    return (object: object, propertyName: string) => registerDecorator({
        name: 'isEmailList', target: object.constructor, propertyName, options,
        validator: {
            validate: (value: unknown) => typeof value === 'string' && splitEmails(value).length > 0 && !invalidEmailIn(value),
            defaultMessage: () => 'Email không hợp lệ; nhiều email thì ngăn bằng dấu chấm phẩy (;).',
        },
    })
}
