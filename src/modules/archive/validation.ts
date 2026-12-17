import { BadRequestException } from '@nestjs/common'

export function clean(v: unknown, max = 250) {
    if (typeof v !== 'string' || !v.trim() || v.trim().length > max)
        throw new BadRequestException('Thiếu thông tin hoặc vượt ' + max + ' ký tự')
    return v.trim()
}
export function uuid(v: unknown) {
    const s = clean(v, 36)
    if (!/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(s))
        throw new BadRequestException('Mã không hợp lệ')
    return s
}
export function checkParent(kind: unknown, parent?: string) {
    const levels = ['warehouse', 'rack', 'level', 'box', 'book']
    const i = levels.indexOf(clean(kind))
    if (i < 0 || levels[i - 1] !== parent)
        throw new BadRequestException('Sai cấp kho, kệ, tầng, thùng hoặc quyển')
    return levels[i]
}
export function validateRecord(r: any) {
    const id = r?.id ? uuid(r.id) : undefined
    const updatedAt = id ? new Date(clean(r.updatedAt)) : undefined
    const year = r?.year == null ? null : Number(r.year)
    if (
        (updatedAt && isNaN(updatedAt.getTime())) ||
        (year !== null && (!Number.isInteger(year) || year < 1900 || year > 2200))
    )
        throw new BadRequestException('Ngày hoặc năm không hợp lệ')
    const links: { source: string; sourceId: string }[] = []
    if (
        !Array.isArray(r?.links) ||
        r.links.length > 100 ||
        !Array.isArray(r.documents) ||
        r.documents.length > 100
    )
        throw new BadRequestException('Danh sách tài liệu không hợp lệ')
    for (const l of r.links)
        links.push({ source: clean(l?.source, 30), sourceId: uuid(l?.sourceId) })
    const documents: string[] = r.documents.map((d: unknown) => clean(d, 600))
    return {
        id,
        updatedAt,
        links,
        data: {
            title: clean(r.title, 500),
            department: clean(r.department, 160),
            category: clean(r.category, 100),
            position: clean(r.position, 40),
            placeId: uuid(r.placeId),
            year,
            documents,
        },
    }
}
