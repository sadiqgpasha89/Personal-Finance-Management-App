import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';

describe('upgrading a database that predates the import ledger', () => {
  it('backfills the ledger from existing imports, keeps both rows of a pre-existing duplicate, and never deletes anything', async () => {
    process.env.LEDGERLY_DB = join(mkdtempSync(join(tmpdir(), 'aa-mig-')), 'old.db');
    delete (globalThis as any).__db; vi.resetModules(); let { run, get, all } = await import('./db');
    run("INSERT INTO users(email,name,pw_hash) VALUES('m@x.test','M','x')"); run("INSERT INTO workspaces(name,owner_id) VALUES('W',1)");
    run("INSERT INTO accounts(workspace_id,name,type,currency,opening_balance) VALUES(1,'Bank','savings','INR',0)");
    run("INSERT INTO bank_links(workspace_id,consent_id,aa_handle,status) VALUES(1,'c1','h','ACTIVE')"); run("INSERT INTO linked_accounts(workspace_id,link_id,fip_id,link_ref,account_id) VALUES(1,1,'f','r',1)");
    const ins = (ext: string | null) => run("INSERT INTO transactions(workspace_id,account_id,posted_date,amount,currency,base_amount,kind,description,external_id) VALUES(1,1,'2026-01-01',100,'INR',100,'income','x',?)", ext);
    ins('dup'); ins('dup'); ins('solo'); ins(null);
    run('DROP TABLE aa_imports');   // what a database from before this change looks like
    (globalThis as any).__db.close(); delete (globalThis as any).__db; vi.resetModules(); ({ run, get, all } = await import('./db'));   // reopening runs the migration
    expect(all('SELECT external_id, txn_id FROM aa_imports ORDER BY external_id')).toEqual([{ external_id: 'dup', txn_id: 1 }, { external_id: 'solo', txn_id: 3 }]);
    expect((get('SELECT COUNT(*) n FROM transactions') as any).n).toBe(4);
    (globalThis as any).__db.close(); delete (globalThis as any).__db;   // nothing deleted, including the duplicate that already existed
  });

  it('links that were hidden as "revoked" before consent states existed become LOCAL_UNLINKED, never REVOKED_REMOTE', async () => {
    delete (globalThis as any).__db; process.env.LEDGERLY_DB = join(mkdtempSync(join(tmpdir(), 'aa-mig2-')), 'old.db'); vi.resetModules(); let { run, get } = await import('./db');
    run("INSERT INTO users(email,name,pw_hash) VALUES('m@x.test','M','x')"); run("INSERT INTO workspaces(name,owner_id) VALUES('W',1)");
    run("INSERT INTO bank_links(workspace_id,consent_id,aa_handle,status) VALUES(1,'c1','h','REVOKED'),(1,'c2','h','ACTIVE')");
    (globalThis as any).__db.close(); delete (globalThis as any).__db; vi.resetModules(); ({ run, get } = await import('./db'));
    expect(get("SELECT status FROM bank_links WHERE consent_id='c1'")!.status).toBe('LOCAL_UNLINKED'); expect(get("SELECT status FROM bank_links WHERE consent_id='c2'")!.status).toBe('ACTIVE');
    (globalThis as any).__db.close(); delete (globalThis as any).__db;
  });
});
