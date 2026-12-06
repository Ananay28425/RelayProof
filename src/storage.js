import { sql, migrationRunner } from '@forge/sql';
import { Problem } from './domain.js';

const tables = [
  ['v001_desks', `CREATE TABLE IF NOT EXISTS rp_desks (
    project_id VARCHAR(20) PRIMARY KEY, desk_id VARCHAR(20) NOT NULL,
    generation INT NOT NULL, enabled BOOLEAN NOT NULL, projection BOOLEAN NOT NULL
  )`],
  ['v002_tests', `CREATE TABLE IF NOT EXISTS rp_tests (
    id CHAR(36) PRIMARY KEY, project_id VARCHAR(20) NOT NULL, revision INT NOT NULL,
    retired BOOLEAN NOT NULL, data JSON NOT NULL, INDEX by_project (project_id, retired, id)
  )`],
  ['v003_changes', `CREATE TABLE IF NOT EXISTS rp_changes (
    project_id VARCHAR(20) NOT NULL, issue_id VARCHAR(20) NOT NULL,
    revision INT NOT NULL, data JSON NOT NULL, PRIMARY KEY (project_id, issue_id)
  )`],
  ['v004_runs', `CREATE TABLE IF NOT EXISTS rp_runs (
    id CHAR(36) PRIMARY KEY, project_id VARCHAR(20) NOT NULL, test_id CHAR(36) NOT NULL,
    actor VARCHAR(128) NOT NULL, state VARCHAR(20) NOT NULL, version INT NOT NULL,
    created_at BIGINT NOT NULL, admitted_at BIGINT NULL, expires_at BIGINT NOT NULL,
    change_issue_id VARCHAR(20) NULL, change_revision INT NULL, data JSON NOT NULL,
    INDEX by_project (project_id, created_at), INDEX by_expiry (expires_at),
    INDEX by_change (project_id, change_issue_id, change_revision, test_id, admitted_at)
  )`],
];

export async function maintain() {
  let runner = migrationRunner;
  for (const [name, statement] of tables) runner = runner.enqueue(name, statement);
  await runner.run();
  await query('DELETE FROM rp_runs WHERE expires_at <= ? ORDER BY expires_at LIMIT 250', Date.now());
}

async function query(statement, ...args) {
  try {
    const prepared = sql.prepare(statement);
    return await (args.length ? prepared.bindParams(...args) : prepared).execute();
  } catch (error) {
    if (error.code === 'SQL_EXECUTION_ERROR' && /doesn.t exist|no such table/i.test(JSON.stringify(error) + error.message)) {
      throw new Problem('initializing', 'RelayProof is preparing storage for this installation. Refresh in a moment.');
    }
    throw error;
  }
}

const rows = async (...args) => (await query(...args)).rows;
const changed = async (...args) => (await query(...args)).rows.affectedRows === 1;
const data = row => typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
const test = row => row && ({ ...data(row), id: row.id, revision: Number(row.revision), retired: Boolean(row.retired) });
const run = row => row && ({ ...data(row), status: row.state, version: Number(row.version),
  admittedAt: row.admitted_at == null ? null : Number(row.admitted_at), expiresAt: Number(row.expires_at) });

export const store = {
  async desk(project) {
    const [row] = await rows('SELECT * FROM rp_desks WHERE project_id = ?', project);
    return row ? { id: row.desk_id, generation: Number(row.generation), enabled: Boolean(row.enabled),
      projection: Boolean(row.projection) } : null;
  },
  async setDesk(project, desk, enabled, projection) {
    await query(`INSERT INTO rp_desks (project_id, desk_id, generation, enabled, projection)
      VALUES (?, ?, 1, ?, ?) ON DUPLICATE KEY UPDATE
      generation = generation + IF(desk_id <> VALUES(desk_id) OR enabled <> VALUES(enabled) OR projection <> VALUES(projection),1,0),
      desk_id = VALUES(desk_id), enabled = VALUES(enabled), projection = VALUES(projection)`,
    project, desk, Number(enabled), Number(projection));
    return this.desk(project);
  },
  async tests(project) {
    return (await rows('SELECT * FROM rp_tests WHERE project_id = ? AND retired = FALSE ORDER BY id LIMIT 101', project)).map(test);
  },
  async test(project, id) {
    const [row] = await rows('SELECT * FROM rp_tests WHERE project_id = ? AND id = ?', project, id);
    return test(row);
  },
  async insertTest(project, definition) {
    await query('INSERT INTO rp_tests (project_id,id,revision,retired,data) VALUES (?,?,1,FALSE,?)',
      project, definition.id, JSON.stringify(definition));
  },
  updateTest(project, id, revision, definition, retired) {
    return changed(`UPDATE rp_tests SET data = ?, retired = ?, revision = revision + 1
      WHERE project_id = ? AND id = ? AND revision = ? AND retired = FALSE`,
    JSON.stringify(definition), Number(retired), project, id, revision);
  },
  async change(project, issueId) {
    const [row] = await rows('SELECT * FROM rp_changes WHERE project_id = ? AND issue_id = ?', project, issueId);
    return row && { ...data(row), revision: Number(row.revision) };
  },
  async projectForChange(issueId) {
    const matches = await rows('SELECT project_id FROM rp_changes WHERE issue_id = ? LIMIT 2', issueId);
    return matches.length === 1 ? matches[0].project_id : null;
  },
  async setChange(project, issueId, after, change) {
    if (after === 0) {
      return changed('INSERT IGNORE INTO rp_changes (project_id,issue_id,revision,data) VALUES (?,?,1,?)',
        project, issueId, JSON.stringify(change));
    }
    return changed(`UPDATE rp_changes SET revision = revision + 1, data = ?
      WHERE project_id = ? AND issue_id = ? AND revision = ?`, JSON.stringify(change), project, issueId, after);
  },
  async insertPreviews(previews) {
    const values = previews.map(() => "(?,?,?,?,'preview',0,?,?,?,?,?)").join(',');
    await query(`INSERT INTO rp_runs
      (id,project_id,test_id,actor,state,version,created_at,expires_at,change_issue_id,change_revision,data)
      VALUES ${values}`, ...previews.flatMap(run => [
      run.id, run.projectId, run.definition.id, run.actor, run.createdAt, run.expiresAt,
      run.change?.id ?? null, run.change?.revision ?? null, JSON.stringify(run),
    ]));
  },
  async run(project, id, now) {
    const [row] = await rows('SELECT * FROM rp_runs WHERE project_id = ? AND id = ? AND expires_at > ?', project, id, now);
    return run(row);
  },
  async history(project, now, issueId) {
    const common = "SELECT * FROM rp_runs WHERE project_id = ? AND expires_at > ? AND state <> 'preview'";
    return (issueId
      ? await rows(common + ' AND change_issue_id = ? ORDER BY admitted_at DESC,id DESC LIMIT 60', project, now, issueId)
      : await rows(common + ' ORDER BY admitted_at DESC,id DESC LIMIT 20', project, now)).map(run);
  },
  async latest(project, issueId, changeRevision, testId) {
    const [row] = await rows(`SELECT * FROM rp_runs WHERE project_id = ? AND change_issue_id = ?
      AND change_revision = ? AND test_id = ? AND admitted_at IS NOT NULL
      ORDER BY admitted_at DESC,id DESC LIMIT 1`, project, issueId, changeRevision, testId);
    return run(row);
  },
  admit(run, now, expires) {
    const linked = Boolean(run.change);
    return changed(`UPDATE rp_runs r
      JOIN rp_desks d ON d.project_id = r.project_id
      JOIN rp_tests t ON t.project_id = r.project_id AND t.id = r.test_id
      ${linked ? 'JOIN rp_changes c ON c.project_id = r.project_id AND c.issue_id = r.change_issue_id' : ''}
      SET r.state = 'creating', r.admitted_at = ?, r.expires_at = ?, r.version = r.version + 1, r.data = ?
      WHERE r.id = ? AND r.project_id = ? AND r.actor = ? AND r.state = 'preview' AND r.expires_at > ?
      AND d.enabled = TRUE AND d.desk_id = ? AND d.generation = ?
      AND t.retired = FALSE AND t.revision = ? ${linked ? 'AND c.revision = r.change_revision' : ''}`,
    now, expires, JSON.stringify(run), run.id, run.projectId, run.actor, now, run.deskId,
    run.deskGeneration, run.definition.revision);
  },
  save(run, next) {
    return changed(`UPDATE rp_runs SET state = ?, version = version + 1, data = ?
      WHERE project_id = ? AND id = ? AND version = ? AND state = ?`,
    next.status, JSON.stringify(next), run.projectId, run.id, run.version, run.status);
  },
};
