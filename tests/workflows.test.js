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
    assert.deepEqual([...deploy.jobs.build_and_deploy_job.needs].sort(), ['integrity_checks', 'tests']);
    assert.equal(deploy.concurrency['cancel-in-progress'], false);
    assert.match(deploy.jobs.build_and_deploy_job.environment, /'push' && 'production'/, 'the approval before a deploy');
    assert.ok('workflow_call' in triggers(byName('tests')));
  });

  it('migrations run only by hand, only from main, and every job with the secret is behind the environment', () => {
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
