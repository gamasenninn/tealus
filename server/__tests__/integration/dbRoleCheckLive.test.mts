/**
 * 起動時の口座の確かめ (見直し A-2) を、試験の DB の本物の口座で流す。RLS_CONTEXT=1 のときだけ
 */
import { setupTestDb, closeTestDb } from '../helpers/db.mts';
import { readDbRoles } from '../../src/db/pool.mts';
import { judgeDbRoles } from '../../src/services/dbRoleCheck.mts';

const d = process.env.RLS_CONTEXT === '1' ? describe : describe.skip;

d('口座の権限 (本物の口座)', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });

  it('★ CI の口座 (tealus_app・tealus_system) は決まりどおりと判定される', async () => {
    const roles = await readDbRoles!();
    expect(roles.app).toEqual({ rolsuper: false, rolbypassrls: false });
    expect(roles.system?.rolbypassrls || roles.system?.rolsuper).toBe(true);
    expect(judgeDbRoles(roles)).toEqual([]);
  });
});
