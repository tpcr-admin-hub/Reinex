/**
 * The GitHub workflows: every file parses, every job has minimal rights, actions are pinned, text from a
 * pull request never becomes shell code, and nothing changes a database or deploys without its guard.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import yaml from 'js-yaml';

const DIRECTORY = new URL('../.github/workflows/', import.meta.url);
const workflows = readdirSync(DIRECTORY).filter((name) => name.endsWith('.yml'))
  .map((name) => ({ name, workflow: yaml.load(readFileSync(new URL(name, DIRECTORY), 'utf8')) }));
const action = yaml.load(readFileSync(new URL('../actions/run-integrity-checks/action.yml', DIRECTORY), 'utf8'));
const installAge = readFileSync(new URL('../actions/install-age/action.yml', DIRECTORY), 'utf8');
const byName = (prefix) => workflows.find(({ name }) => name.startsWith(prefix)).workflow;
// YAML 1.1 reads the key `on` as true.
const triggers = (workflow) => workflow.on ?? workflow[true];
const allSteps = [
  ...workflows.flatMap(({ name, workflow }) => Object.values(workflow.jobs).flatMap((job) => (job.steps ?? []).map((step) => ({ name, step })))),
  ...action.runs.steps.map((step) => ({ name: 'action.yml', step })),
];

describe('GitHub workflows', () => {
  it('every action is pinned to a commit', () => {
    const uses = allSteps.filter(({ step }) => step.uses && !step.uses.startsWith('./'));
    assert.ok(uses.length > 10);
    for (const { name, step } of uses) assert.match(step.uses, /@[0-9a-f]{40}$/, `${name}: ${step.uses}`);
  });

  it('the downloaded encryption tool is checked before it is installed', () => {
    assert.match(installAge, /AGE_SHA256: [0-9a-f]{64}\n/);
    assert.ok(installAge.indexOf('sha256sum --check') > 0 && installAge.indexOf('sha256sum --check') < installAge.indexOf('sudo tar'));
  });

  it('every job has explicit permissions, and only the report jobs may write', () => {
    for (const { name, workflow } of workflows) {
      for (const [job, definition] of Object.entries(workflow.jobs)) {
        const permissions = definition.permissions ?? workflow.permissions;
        assert.equal(permissions?.contents, 'read', `${name} ${job}`);
        const writes = Object.entries(permissions).filter(([, value]) => value === 'write').map(([key]) => key);
        assert.ok(writes.every((key) => key === 'pull-requests' || key === 'issues'), `${name} ${job}: ${writes}`);
      }
    }
  });

  it('a script gets values only through env, never pasted into its text', () => {
    for (const { name, step } of allSteps) {
      assert.doesNotMatch(step.run ?? '', /\$\{\{/, `${name}: ${step.name}`);
      assert.doesNotMatch(step.with?.script ?? '', /\$\{\{/, `${name}: ${step.name}`);
    }
  });

  it('every job uses the same Node version as the API runtime', () => {
    const config = JSON.parse(readFileSync(new URL('../public/staticwebapp.config.json', import.meta.url), 'utf8'));
    const version = Number(config.platform.apiRuntime.split(':')[1]);
    for (const { name, step } of allSteps) {
      if (step.uses?.startsWith('actions/setup-node@')) assert.equal(step.with['node-version'], version, name);
    }
  });

  it('a deploy waits for the tests and is never cut off', () => {
    const deploy = byName('azure-');
    assert.equal(deploy.jobs.tests.uses, './.github/workflows/tests.yml');
    assert.deepEqual([...deploy.jobs.build_and_deploy_job.needs].sort(), ['database_job', 'integrity_checks', 'tests']);
    assert.equal(deploy.concurrency['cancel-in-progress'], false);
    assert.match(deploy.jobs.build_and_deploy_job.environment, /'push' && 'production'/, 'the approval before a deploy');
    assert.ok('workflow_call' in triggers(byName('tests')));
  });

  it('a release is approved after its plan is shown, and backs up before it migrates and deploys', () => {
    const { plan_job: plan, database_job: database, build_and_deploy_job: site, ready_job: ready } = byName('azure-').jobs;
    assert.equal(ready.needs, 'build_and_deploy_job');
    assert.match(ready.if, /build_and_deploy_job\.result == 'success'/);
    assert.deepEqual([...plan.needs].sort(), ['integrity_checks', 'tests']);
    assert.equal(plan.environment, undefined, 'the plan is shown before the approval');
    assert.equal(database.needs, 'plan_job');
    assert.equal(database.environment, 'production-db');
    for (const job of [plan, database]) assert.equal(job.if, "github.event_name == 'push'");
    assert.match(site.if, /needs\.tests\.result == 'success'/);
    assert.match(site.if, /needs\.integrity_checks\.result == 'success'/);
    assert.match(site.if, /needs\.database_job\.result == 'success' \|\| \(github\.event_name == 'pull_request'/);

    const runs = database.steps.map((step) => step.run ?? '');
    const at = (text) => runs.findIndex((run) => run.includes(text));
    assert.ok(at('migrate.js --list') >= 0 && at('migrate.js --list') < at('release-database.js backup'));
    assert.ok(at('release-database.js backup') < at('migrate.js --apply'));
    for (const text of ['release-database.js backup', 'migrate.js --apply']) {
      const step = database.steps[at(text)];
      assert.equal(step.if, "steps.list.outputs.work == 'true'", 'the backup and the change run together or not at all');
      assert.match(step.run, /set -o pipefail/, 'a failure is not hidden by tee');
      assert.equal(step['continue-on-error'], undefined);
    }
  });

  it('migrations run only by hand or in a release, only from main, and every job with the secret is behind the environment', () => {
    const migrate = byName('migrate');
    assert.deepEqual(Object.keys(triggers(migrate)), ['workflow_dispatch']);
    assert.equal(triggers(migrate).workflow_dispatch.inputs.mode.default, 'plan');
    const { check, plan, change } = migrate.jobs;
    assert.match(check.steps[0].run, /refs\/heads\/main/);
    assert.equal(plan.needs, 'check');
    assert.equal(change.needs, 'plan');
    assert.equal(change.if, "inputs.mode != 'plan'");
    for (const { name, workflow } of workflows) {
      for (const [job, definition] of Object.entries(workflow.jobs)) {
        if (JSON.stringify(definition).includes('secrets.MIGRATION_')) assert.equal(definition.environment, 'production-db', `${name} ${job}`);
      }
    }
    for (const step of [...plan.steps, ...change.steps]) assert.doesNotMatch(step.run ?? '', /--verbose/);
  });
});
