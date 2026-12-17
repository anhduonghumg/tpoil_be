import { execFile } from 'child_process'
import { access, readdir } from 'fs/promises'
import { win32 } from 'path'

/** Respect explicit configuration and PATH before trying Windows installer locations. */
export async function resolvePgDump(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string> {
    const configured = env.PG_DUMP_PATH?.trim()
    if (configured) return configured

    const onPath = await new Promise<boolean>(resolve => {
        execFile('pg_dump', ['--version'], { env, windowsHide: true, timeout: 5000 }, error => resolve(!error))
    })
    if (onPath || platform !== 'win32') return 'pg_dump'

    const roots = [...new Set([env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)'], 'C:\\Program Files'].filter((root): root is string => Boolean(root)))]
    const candidates: { version: string; executable: string }[] = []
    for (const root of roots) {
        const directory = win32.join(root, 'PostgreSQL')
        let versions: string[]
        try { versions = await readdir(directory) }
        catch { continue }
        for (const version of versions.filter(version => /^\d+(?:\.\d+)*$/.test(version))) {
            candidates.push({ version, executable: win32.join(directory, version, 'bin', 'pg_dump.exe') })
        }
    }
    // A newer client can dump older servers; prefer the newest installed client.
    candidates.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }))
    for (const candidate of candidates) {
        try { await access(candidate.executable); return candidate.executable }
        catch { /* Partial installations may not contain command-line tools. */ }
    }
    return 'pg_dump'
}
