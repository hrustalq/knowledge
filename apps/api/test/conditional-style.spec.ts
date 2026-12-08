import { describe, expect, it, vi } from 'vitest';
import rule from '../../packages/eslint-plugin/rules/no-complex-conditional.mjs';
import {
  findGrowth,
  shrinkBaseline,
} from '../../scripts/lint-conditionals.mjs';

const literal = (value: unknown) => ({ type: 'Literal', value });
const object = { type: 'ObjectExpression' };

describe('conditional style', () => {
  it('rejects conditional spreads and object-or-null returns, not scalar choices', () => {
    const report = vi.fn();
    const visitor = rule.create({ report, sourceCode: { parserServices: {} } });

    visitor.ConditionalExpression({
      parent: { type: 'SpreadElement' },
      consequent: object,
      alternate: object,
    });
    visitor.ConditionalExpression({
      parent: { type: 'ReturnStatement' },
      consequent: object,
      alternate: literal(null),
    });
    visitor.ConditionalExpression({
      parent: { type: 'VariableDeclarator' },
      consequent: literal('on'),
      alternate: literal('off'),
    });
    visitor.ConditionalExpression({
      parent: { type: 'AssignmentExpression' },
      consequent: object,
      alternate: literal(null),
    });

    expect(
      report.mock.calls.map(([diagnostic]) => diagnostic.messageId),
    ).toEqual(['spread', 'return']);
  });

  it('fails growth per file and rule, including previously clean files', () => {
    const baseline = {
      'apps/api': { 'src/old.ts': { 'no-nested-ternary': 2 } },
    };
    const current = {
      'apps/api': {
        'src/old.ts': { 'no-nested-ternary': 3 },
        'src/new.ts': { 'knowledge/no-complex-conditional': 1 },
      },
    };

    expect(findGrowth(current, baseline)).toEqual([
      {
        workspace: 'apps/api',
        file: 'src/old.ts',
        rule: 'no-nested-ternary',
        count: 3,
        allowed: 2,
      },
      {
        workspace: 'apps/api',
        file: 'src/new.ts',
        rule: 'knowledge/no-complex-conditional',
        count: 1,
        allowed: 0,
      },
    ]);
  });

  it('shrinks fixed baseline entries without admitting new ones', () => {
    const baseline = {
      'apps/api': {
        'src/fixed.ts': { 'no-nested-ternary': 1 },
        'src/old.ts': { 'no-nested-ternary': 2 },
      },
    };
    const current = {
      'apps/api': {
        'src/old.ts': { 'no-nested-ternary': 1 },
        'src/new.ts': { 'no-nested-ternary': 1 },
      },
    };

    expect(shrinkBaseline(current, baseline)).toEqual({
      'apps/api': { 'src/old.ts': { 'no-nested-ternary': 1 } },
    });
  });
});
