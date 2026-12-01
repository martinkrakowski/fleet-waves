import { describe, expect, it } from 'vitest';

import { BUILT_IN_TOOLS, isToolId } from '../descriptors.js';
import type { ToolDescriptor, ToolCostSource } from '../types.js';

const COST_SOURCES: readonly ToolCostSource[] = [
  'plan-quota',
  'free-tier',
  'pay-per-token',
  'mixed',
];

describe('BUILT_IN_TOOLS', () => {
  it('actually-asserts the product list is non-empty with exactly the four shipped descriptors', () => {
    // Fails if BUILT_IN_TOOLS were emptied or a descriptor were dropped.
    expect(BUILT_IN_TOOLS.length).toBe(4);
  });

  it('actually-asserts every tool id and displayName in the list is unique', () => {
    // A duplicate id or displayName (e.g. one descriptor copied over
    // another with the id left stale) makes the Set smaller than the list.
    const ids = new Set(BUILT_IN_TOOLS.map((tool) => tool.id));
    const displayNames = new Set(
      BUILT_IN_TOOLS.map((tool) => tool.displayName),
    );
    expect(ids.size).toBe(BUILT_IN_TOOLS.length);
    expect(displayNames.size).toBe(BUILT_IN_TOOLS.length);
  });

  it('actually-asserts every descriptor carries a complete, non-empty detect, signIn and models shape', () => {
    for (const tool of BUILT_IN_TOOLS as readonly ToolDescriptor[]) {
      expect(tool.id.length).toBeGreaterThan(0);
      expect(tool.displayName.length).toBeGreaterThan(0);
      expect(tool.detect.argv.length).toBeGreaterThan(0);
      expect(tool.detect.argv.every((arg) => typeof arg === 'string')).toBe(
        true,
      );
      expect(tool.signIn.argv.length).toBeGreaterThan(0);
      expect(tool.signIn.argv.every((arg) => typeof arg === 'string')).toBe(
        true,
      );
      expect(typeof tool.signIn.interpret).toBe('function');
      expect(typeof tool.models.parse).toBe('function');
    }
  });

  it('actually-asserts every descriptor records boolean capabilities and a known costSource', () => {
    for (const tool of BUILT_IN_TOOLS as readonly ToolDescriptor[]) {
      expect(typeof tool.capabilities.canRunCommands).toBe('boolean');
      expect(typeof tool.capabilities.readOnlyMode).toBe('boolean');
      expect(typeof tool.capabilities.needsAllowRules).toBe('boolean');
      expect(typeof tool.capabilities.headless).toBe('boolean');
      expect(COST_SOURCES).toContain(tool.costSource);
    }
  });

  it('actually-asserts every invocation template is a non-empty argv containing the {model} and {prompt} placeholders', () => {
    for (const tool of BUILT_IN_TOOLS as readonly ToolDescriptor[]) {
      const template = tool.invocation.argvTemplate;
      expect(template.length).toBeGreaterThan(0);
      expect(template.some((arg) => arg.includes('{model}'))).toBe(true);
      expect(template.some((arg) => arg.includes('{prompt}'))).toBe(true);
    }
  });

  it('actually-asserts mode-keyed capability and invocation maps list both modes and default to edit-only', () => {
    for (const tool of BUILT_IN_TOOLS as readonly ToolDescriptor[]) {
      if (tool.capabilitiesByMode !== undefined) {
        expect(Object.keys(tool.capabilitiesByMode).sort()).toEqual([
          'edit-only',
          'full',
        ]);
        // The modeless `capabilities` block is the conservative default:
        // it must equal the edit-only set field by field.
        const editOnly = tool.capabilitiesByMode['edit-only'];
        expect(tool.capabilities).toEqual(editOnly);
      }
      if (tool.invocationByMode !== undefined) {
        expect(Object.keys(tool.invocationByMode).sort()).toEqual([
          'edit-only',
          'full',
        ]);
        expect(tool.invocation.argvTemplate).toEqual(
          tool.invocationByMode['edit-only'].argvTemplate,
        );
      }
    }
  });
});

describe('isToolId', () => {
  it('actually-asserts true exactly for the built-in tool ids', () => {
    for (const tool of BUILT_IN_TOOLS) {
      expect(isToolId(tool.id)).toBe(true);
    }
  });

  // Cost: O(1) set lookup per call; the list of built-in ids is fixed at
  // module load and never scanned per query.
  it('actually-asserts false for null, undefined, non-string primitives, objects and arrays', () => {
    for (const value of [
      null,
      undefined,
      0,
      42,
      true,
      Symbol('x'),
      ['claude-code'],
      { id: 'claude-code' },
      new String('claude-code'),
    ]) {
      expect(isToolId(value)).toBe(false);
    }
  });

  it('actually-asserts false for empty, unknown and prototype-polluting key strings', () => {
    for (const value of [
      '',
      'codex',
      '__proto__',
      'constructor',
      'prototype',
      'toString',
    ]) {
      expect(isToolId(value)).toBe(false);
    }
  });
});
