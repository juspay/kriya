/** @jest-environment node */
import { randomUUID } from 'crypto';
import {
  assertGoalPreserved,
  buildCompletionQuestions,
  estimateRequestBytes,
  questionRotations,
} from '@/agent/request';
import { createTypeSafeTaskDecider } from '@/agent/typesafe';
import { evaluateFullGate } from '@/agent/verify';
import {
  TASK_CALLER_CONTEXT_ONLY,
  TASK_DEFAULT_CONFIDENCE,
  TASK_LIMITS,
  TASK_NONE_APPROPRIATE,
} from '@/types';
import type {
  TaskCallContext,
  TaskHttp,
  TaskQuestionSet,
  TaskVerifyCompletionRequest,
} from '@/types';
import { makeObservation, makePageElements } from './helpers/agent-fixtures';

const GUARD_KEY = 'completion_part_whole_goal';
const GOAL = 'Reserve two stools and one table using the saved delivery and payment methods';

const requestFor = (
  goal = GOAL,
  overrides: Partial<TaskVerifyCompletionRequest> = {}
): TaskVerifyCompletionRequest => ({
  goal,
  step: 2,
  observation: makeObservation({ elements: makePageElements() }),
  history: [],
  inputs: [],
  collectedEvidence: [],
  expected: [],
  evidenceSlots: 1,
  expectAnswer: false,
  maxStateBytes: TASK_LIMITS.modelStateBytes,
  ...overrides,
});

const contextFor = (request: TaskVerifyCompletionRequest): TaskCallContext => ({
  goal: request.goal,
  step: request.step,
  runId: 'run_000000000001',
  callIndex: 1,
});

const completionQuestions = (set: TaskQuestionSet) =>
  Object.entries(set.questions).filter(([key]) => key.startsWith('completion'));

const fakeHttp =
  (
    sets: TaskQuestionSet[],
    guardChoice = 'SATISFIED',
    guardConfidence = 0.91,
    mutate?: (answers: Record<string, unknown>) => void
  ): TaskHttp =>
  async (_url, init) => {
    const set = JSON.parse(init.body) as TaskQuestionSet;
    sets.push(set);
    const answers: Record<string, unknown> = Object.fromEntries(
      Object.entries(set.questions).map(([key, question]) => {
        const choices = Object.keys(question.criteria);
        const choice =
          key === GUARD_KEY
            ? guardChoice
            : key.startsWith('completion')
              ? 'SATISFIED'
              : key === 'answer'
                ? 'YES'
                : (choices.find(value => value !== TASK_NONE_APPROPRIATE) ?? TASK_NONE_APPROPRIATE);
        return [
          key,
          {
            type: 'choice',
            choice,
            confidence: key === GUARD_KEY ? guardConfidence : 0.97,
            probabilities: Object.fromEntries(
              choices.map(value => [value, value === choice ? 1 : 0])
            ),
          },
        ];
      })
    );
    mutate?.(answers);
    return {
      ok: true,
      status: 200,
      header: () => null,
      json: async () => ({ model: 'jev-1.13.0', answers }),
    };
  };

describe('conjunction whole-goal completion guard', () => {
  it('adds exactly one mandatory whole-goal verdict alongside every literal fragment', () => {
    const request = requestFor();
    const set = buildCompletionQuestions(request, { clauseSplit: 'conjunction', rotate: false });
    const guards = completionQuestions(set).filter(
      ([, question]) => question.instructions['wholeGoalGuard'] === 'true'
    );
    expect(guards).toHaveLength(1);
    expect(guards[0]?.[0]).toBe(GUARD_KEY);
    const guardian = set.questions[GUARD_KEY];
    expect(guardian?.instructions).toMatchObject({
      goal: GOAL,
      requirement: GOAL,
      wholeGoalGuard: 'true',
    });
    expect(Object.keys(guardian?.criteria ?? {})).toEqual([
      'SATISFIED',
      'NOT_SATISFIED',
      'UNCERTAIN',
    ]);
    expect(guardian?.instructions['rules']).toContain('quantities');
    expect(guardian?.instructions['rules']).toContain('negative constraints');
    expect(guardian?.instructions['rules']).toContain('current record');
    expect(guardian?.instructions['rules']).toContain('separately matching fragments do not prove');
    expect(
      completionQuestions(set)
        .filter(([key]) => key !== GUARD_KEY)
        .map(([, question]) => question.instructions['requirement'])
    ).toEqual(['Reserve two stools', 'one table using the saved delivery', 'payment methods']);
    for (const question of Object.values(set.questions))
      expect(question.instructions['goal']).toBe(GOAL);
    expect(assertGoalPreserved(set, GOAL)).toEqual({ ok: true });
  });

  it.each(['NOT_SATISFIED', 'UNCERTAIN', 'SATISFIED'])(
    'requires the actual whole-goal %s verdict even when every fragment is SATISFIED',
    async guardChoice => {
      const sets: TaskQuestionSet[] = [];
      const request = requestFor();
      const decider = createTypeSafeTaskDecider({
        apiKey: randomUUID(),
        http: fakeHttp(sets, guardChoice, 0.73),
        completionClauseSplit: 'conjunction',
      });
      const result = await decider.verifyCompletion(request, contextFor(request));
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.code);
      expect(sets).toHaveLength(1);
      expect(result.decision.verdict).toBe(guardChoice);
      expect(result.decision.confidence).toBe(0.73);
      expect(sets[0]?.questions[GUARD_KEY]).toBeDefined();
      expect(result.exchange.answers?.[GUARD_KEY]).toEqual({
        choice: guardChoice,
        confidence: 0.73,
      });
      const gate = evaluateFullGate({
        goal: request.goal,
        observation: request.observation,
        observationOrdinal: 10,
        receivedAt: 1_700_000_010_000,
        ledger: [],
        collected: [],
        floors: { ...TASK_DEFAULT_CONFIDENCE, completion: 0.7 },
        minEvidence: 1,
        allowUncertainCompletion: false,
        requireGrounded: false,
        decision: result.decision,
      });
      expect(gate.passed).toBe(guardChoice === 'SATISFIED');
      if (guardChoice !== 'SATISFIED') {
        expect(gate.failures.map(failure => failure.code)).toContain(
          guardChoice === 'UNCERTAIN' ? 'VERIFIER_UNCERTAIN' : 'VERIFIER_NOT_SATISFIED'
        );
      }
    }
  );

  it('keeps a low actual guard confidence below the configured completion floor', async () => {
    const request = requestFor();
    const decider = createTypeSafeTaskDecider({
      apiKey: randomUUID(),
      http: fakeHttp([], 'SATISFIED', 0.18),
      completionClauseSplit: 'conjunction',
    });
    const result = await decider.verifyCompletion(request, contextFor(request));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.decision.confidence).toBe(0.18);
    const gate = evaluateFullGate({
      goal: request.goal,
      observation: request.observation,
      observationOrdinal: 10,
      receivedAt: 1_700_000_010_000,
      ledger: [],
      collected: [],
      floors: { ...TASK_DEFAULT_CONFIDENCE, completion: 0.8 },
      minEvidence: 1,
      allowUncertainCompletion: false,
      requireGrounded: false,
      decision: result.decision,
    });
    expect(gate.passed).toBe(false);
    expect(gate.failures).toContainEqual({ code: 'CONFIDENCE_BELOW_FLOOR', detail: 'verdict' });
    expect(gate.confidence).toBe(0.18);
  });

  it('never offers or accepts caller context as a whole-goal guard verdict', async () => {
    const request = requestFor();
    const sets: TaskQuestionSet[] = [];
    const decider = createTypeSafeTaskDecider({
      apiKey: randomUUID(),
      http: fakeHttp(sets, TASK_CALLER_CONTEXT_ONLY),
      completionClauseSplit: 'conjunction',
    });
    const result = await decider.verifyCompletion(request, contextFor(request));
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'CHOICE_NOT_OFFERED', retryable: false },
    });
    expect(sets[0]?.questions[GUARD_KEY]?.criteria[TASK_CALLER_CONTEXT_ONLY]).toBeUndefined();
  });

  it('refuses a missing whole-goal answer instead of accepting satisfied fragments', async () => {
    const request = requestFor();
    const decider = createTypeSafeTaskDecider({
      apiKey: randomUUID(),
      http: fakeHttp([], 'SATISFIED', 0.91, answers => {
        delete answers[GUARD_KEY];
      }),
      completionClauseSplit: 'conjunction',
    });
    expect(await decider.verifyCompletion(request, contextFor(request))).toMatchObject({
      ok: false,
      error: { code: 'INVALID_RESPONSE', retryable: false },
    });
  });

  it('adds no fabricated citation when all actual evidence choices are NONE_APPROPRIATE', async () => {
    const request = requestFor();
    const decider = createTypeSafeTaskDecider({
      apiKey: randomUUID(),
      http: fakeHttp([], 'SATISFIED', 0.91, answers => {
        const current = answers['evidence_1'] as {
          readonly probabilities: Readonly<Record<string, number>>;
        };
        answers['evidence_1'] = {
          type: 'choice',
          choice: TASK_NONE_APPROPRIATE,
          confidence: 0.97,
          probabilities: Object.fromEntries(
            Object.keys(current.probabilities).map(choice => [
              choice,
              choice === TASK_NONE_APPROPRIATE ? 1 : 0,
            ])
          ),
        };
      }),
      completionClauseSplit: 'conjunction',
    });
    const result = await decider.verifyCompletion(request, contextFor(request));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.decision.evidenceTargetIds).toEqual([]);
    expect(result.decision.confidence).toBe(0.91);
    const gate = evaluateFullGate({
      goal: request.goal,
      observation: request.observation,
      observationOrdinal: 10,
      receivedAt: 1_700_000_010_000,
      ledger: [],
      collected: [],
      floors: { ...TASK_DEFAULT_CONFIDENCE },
      minEvidence: 1,
      allowUncertainCompletion: false,
      requireGrounded: false,
      decision: result.decision,
    });
    expect(gate.passed).toBe(false);
    expect(gate.failures).toContainEqual({ code: 'EVIDENCE_MISSING' });
  });

  it.each([
    'Use the saved address and payment method',
    'Reserve two stools and one table and keep delivery updates off',
    'Search "bread and butter" and leave saved preferences unchanged',
  ])('retains the literal whole-goal guard under request trimming for %s', goal => {
    const request = requestFor(goal, {
      observation: makeObservation({
        elements: makePageElements(),
        text: 'unrelated page content '.repeat(400),
      }),
    });
    const baseline = buildCompletionQuestions(request, {
      clauseSplit: 'conjunction',
      rotate: false,
    });
    const compact = buildCompletionQuestions(request, {
      clauseSplit: 'conjunction',
      maxRequestBytes: 11000,
      rotate: false,
    });
    expect(compact.questions[GUARD_KEY]).toEqual(baseline.questions[GUARD_KEY]);
    expect(
      compact.state.truncation.textTruncated || compact.state.truncation.elementsOmitted > 0
    ).toBe(true);
    expect(estimateRequestBytes(compact, 'jev-latest')).toBeLessThanOrEqual(11000);
    expect(assertGoalPreserved(compact, goal)).toEqual({ ok: true });
  });

  it('refuses an undersized request before HTTP without dropping the mandatory guard', async () => {
    const request = requestFor();
    const set = buildCompletionQuestions(request, {
      clauseSplit: 'conjunction',
      maxRequestBytes: 1000,
    });
    expect(set.questions[GUARD_KEY]).toBeDefined();
    expect(estimateRequestBytes(set, 'jev-latest')).toBeGreaterThan(1000);
    const http = jest.fn<ReturnType<TaskHttp>, Parameters<TaskHttp>>();
    const decider = createTypeSafeTaskDecider({
      apiKey: randomUUID(),
      http,
      maxRequestBytes: 1000,
      completionClauseSplit: 'conjunction',
    });
    expect(await decider.verifyCompletion(request, contextFor(request))).toMatchObject({
      ok: false,
      error: { code: 'REQUEST_TOO_LARGE', retryable: false },
    });
    expect(http).not.toHaveBeenCalled();
  });

  it('retains eight capped fragments including overflow and a separate ninth whole-goal question', () => {
    const clauses = Array.from(
      { length: 12 },
      (_, index) => `Preserve requested state ${index + 1}`
    );
    const request = requestFor(clauses.join(' and '));
    const set = buildCompletionQuestions(request, { clauseSplit: 'conjunction', rotate: false });
    const fragments = completionQuestions(set).filter(([key]) => key !== GUARD_KEY);
    expect(fragments).toHaveLength(8);
    expect(fragments[7]?.[1].instructions['requirement']).toBe(clauses.slice(7).join(', '));
    expect(completionQuestions(set)).toHaveLength(9);
    expect(set.questions[GUARD_KEY]?.instructions['requirement']).toBe(request.goal);
    expect(estimateRequestBytes(set, 'jev-latest')).toBeLessThanOrEqual(30000);
  });

  it('preserves quoted conjunctions while guarding the original combined relationship', () => {
    const goal =
      'Search “bread and butter” and use "daily and weekly" preferences and keep updates off';
    const set = buildCompletionQuestions(requestFor(goal), {
      clauseSplit: 'conjunction',
      rotate: false,
    });
    expect(
      completionQuestions(set)
        .filter(([key]) => key !== GUARD_KEY)
        .map(([, question]) => question.instructions['requirement'])
    ).toEqual([
      'Search “bread and butter”',
      'use "daily and weekly" preferences',
      'keep updates off',
    ]);
    expect(set.questions[GUARD_KEY]?.instructions['requirement']).toBe(goal);
  });

  it.each([0, 1, 2, 7])(
    'rotates all three actual guard options deterministically at step %s',
    step => {
      const request = requestFor(GOAL, { step });
      const fixed = buildCompletionQuestions(request, {
        clauseSplit: 'conjunction',
        rotate: false,
      });
      const rotated = buildCompletionQuestions(request, { clauseSplit: 'conjunction' });
      const offset = questionRotations(rotated, step, true)[GUARD_KEY] ?? 0;
      const base = Object.keys(fixed.questions[GUARD_KEY]?.criteria ?? {});
      expect(Object.keys(rotated.questions[GUARD_KEY]?.criteria ?? {})).toEqual([
        ...base.slice(offset),
        ...base.slice(0, offset),
      ]);
      expect(rotated).toEqual(buildCompletionQuestions(request, { clauseSplit: 'conjunction' }));
    }
  );

  it.each([
    requestFor(),
    requestFor('Reserve two stools, preserve saved methods. Keep updates off'),
    requestFor('Are the delivery and payment methods saved?', { expectAnswer: true }),
  ])('keeps default punctuation and answer request bodies exactly unchanged', request => {
    const baseline = buildCompletionQuestions(request);
    expect(buildCompletionQuestions(request, { clauseSplit: 'punctuation' })).toEqual(baseline);
    expect(baseline.questions[GUARD_KEY]).toBeUndefined();
    if (request.expectAnswer) {
      expect(buildCompletionQuestions(request, { clauseSplit: 'conjunction' })).toEqual(baseline);
    }
  });

  it('adds no guard for a single unsplit action requirement', () => {
    const request = requestFor('Keep the existing preferences unchanged');
    const set = buildCompletionQuestions(request, { clauseSplit: 'conjunction' });
    expect(set.questions[GUARD_KEY]).toBeUndefined();
    expect(set).toEqual(buildCompletionQuestions(request));
  });
});
