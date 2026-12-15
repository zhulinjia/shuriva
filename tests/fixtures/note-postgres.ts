import { randomBytes, randomUUID } from "node:crypto"
import { Client } from "pg"
import type { DatasourceInput } from "../../shared/schemas/datasource.js"

type Input = Extract<DatasourceInput, { engine: "postgresql" }>
type Member = { id: number; nickname: string; note: string | null; version: number; scope: string }

// Use the same PID, data directory and port checks as check:databases.
type TemporaryDatabases = {
    temporaryDirectory(resources: AsyncDisposableStack): string
    startPostgres(resources: AsyncDisposableStack, root: string, bin: string): Promise<{ config: Input["config"]; admin: Client }>
}

export async function startNotePostgres(bin: string) {
    const helpers = new URL("../../scripts/temporary-databases.mjs", import.meta.url)
    const { startPostgres, temporaryDirectory }: TemporaryDatabases = await import(helpers.href)
    const resources = new AsyncDisposableStack()
    try {
        const pg = await startPostgres(resources, temporaryDirectory(resources), bin)
        const resourceId = randomUUID()
        const database = "shuriva_note_" + resourceId.replaceAll("-", "")
        await pg.admin.query(`CREATE DATABASE ${database}`)
        const config = { ...pg.config, database }
        const source: Input = { engine: "postgresql", name: "备注试点库", config }
        const admin = new Client({ ...config, user: "postgres", password: pg.admin.password, connectionTimeoutMillis: 5000 })
        await admin.connect()
        resources.defer(() => admin.end())
        const writer = { user: "note_writer", password: randomBytes(24).toString("hex") }
        const verifier = { user: "note_verifier", password: randomBytes(24).toString("hex") }
        try {
            for (const { user, password } of [writer, verifier]) {
                await admin.query(`CREATE ROLE ${user} LOGIN PASSWORD '${password}'`)
            }
        } catch {
            throw new Error("无法创建临时 PostgreSQL 试点角色。")
        }
        await admin.query(`
            REVOKE ALL ON DATABASE ${database} FROM PUBLIC;
            GRANT CONNECT ON DATABASE ${database} TO reader, note_writer, note_verifier;
            REVOKE CREATE ON SCHEMA public FROM PUBLIC;
            CREATE TABLE public.members (
                id integer PRIMARY KEY, nickname text NOT NULL, note text, version integer NOT NULL, scope text NOT NULL
            );
            INSERT INTO public.members VALUES (1, '小林', '原备注', 7, 'enabled'), (2, '小周', '受限备注', 7, 'disabled');
            GRANT SELECT ON public.members TO reader;
            GRANT SELECT(id, nickname, note, version, scope), UPDATE(note, version) ON public.members TO note_writer;
            ALTER TABLE public.members ENABLE ROW LEVEL SECURITY;
            CREATE POLICY read_members ON public.members FOR SELECT TO reader USING (true);
            CREATE POLICY write_members ON public.members TO note_writer USING (scope = 'enabled') WITH CHECK (scope = 'enabled');
            CREATE SCHEMA shuriva;
            GRANT USAGE ON SCHEMA shuriva TO reader, note_writer, note_verifier;
            CREATE TABLE shuriva.note_receipts (
                execution_id text PRIMARY KEY, digest text NOT NULL, version integer NOT NULL,
                result text NOT NULL CHECK (result = 'succeeded')
            );
            CREATE TABLE shuriva.note_resource (
                singleton boolean PRIMARY KEY CHECK (singleton), resource_id text NOT NULL, receipts oid NOT NULL
            );
            GRANT SELECT ON shuriva.note_resource TO reader, note_writer, note_verifier;
            GRANT INSERT ON shuriva.note_receipts TO note_writer;
            GRANT SELECT ON shuriva.note_receipts TO note_verifier;
        `)
        await admin.query("INSERT INTO shuriva.note_resource VALUES (true, $1, 'shuriva.note_receipts'::regclass)", [resourceId])
        return {
            source,
            writer,
            verifier,
            resourceId,
            admin,
            async row(id = 1) {
                const { rows } = await admin.query<Member>("SELECT * FROM public.members WHERE id = $1", [id])
                if (!rows[0]) throw new Error("临时会员不存在。")
                return rows[0]
            },
            async receiptCount() {
                const { rows } = await admin.query<{ count: number }>("SELECT count(*)::integer AS count FROM shuriva.note_receipts")
                return rows[0]!.count
            },
            close: () => resources.disposeAsync(),
        }
    } catch (error) {
        await resources.disposeAsync()
        throw error
    }
}
