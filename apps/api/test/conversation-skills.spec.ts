import { describe, expect, it, vi } from 'vitest';
import { AiSkillsService, type TurnSkill } from '../src/ai/ai-skills.service.js';
import { conversationSkillMatcher } from '../src/assistant/conversation-skills.js';

const release = {
  id: 'id', name: 'Release notes', description: 'Summarize shipped changes', instructions: 'Use headings',
  triggers: ['release', 'релиз', 'write changelog', 'список изменений'],
} as TurnSkill;

function setup(content: string, verdict = '1', roster = [release]) {
  const skills = new AiSkillsService({} as never, {} as never);
  vi.spyOn(skills, 'activeSkills').mockResolvedValue(roster);
  const chat = vi.fn(async () => verdict);
  const match = conversationSkillMatcher({ chat } as never, {} as never, content, []);
  return { chat, run: (pins: string[] = []) => skills.forTurn('ws', content, pins, undefined, match) };
}

describe('interactive skill triggers', () => {
  it.each(['RELEASE!', ' Релиз: версия 2', 'Write   changelog', 'Список изменений.', '<span data-kn-agent="author">@author</span> release'])(
    'applies an exact command without an extra provider call (%s)', async text => {
      const { run, chat } = setup(text);
      expect(await run()).toEqual([release]);
      expect(chat).not.toHaveBeenCalled();
    },
  );

  it.each([
    'pre-release', 'RELEASE_ID', 'released', 'релизный', 'суперрелиз', 'release.md', 'v1/release', 'release2',
    'https://example.org/release', '[release](https://example.org)', 'team@release.org', '@release',
    'Show me `release`', '~~~md\nrelease\n~~~', '```\nrelease', '> release', 'Explain "release"', 'Слово «релиз»',
    'Don’t use release', 'Please do not draft a release', 'without release', 'Не пиши список изменений',
    'Без навыка релиз', 'Trigger word: release', 'Триггер релиз', '<span data-kn-agent="release">@release</span>',
  ])('keeps rejected literals out of semantic selection too (%s)', async text => {
    const { run, chat } = setup(text);
    expect(await run()).toEqual([]);
    expect(chat).not.toHaveBeenCalled();
  });

  it('checks intent for an incidental mention and considers later whole words', async () => {
    const incidental = setup('When is the release?', '0');
    expect(await incidental.run()).toEqual([]);
    expect(incidental.chat).toHaveBeenCalledOnce();
    const request = setup('For the prerelease, write the release notes');
    expect(await request.run()).toEqual([release]);
    expect(request.chat).toHaveBeenCalledOnce();
  });

  it('never chooses between conflicting triggers by order and respects pins', async () => {
    const other = { ...release, id: 'other' };
    const { run, chat } = setup('release', '1', [release, other]);
    expect(await run()).toEqual([]);
    expect(chat).not.toHaveBeenCalled();
    expect(await setup('do not draft a release').run([release.id])).toEqual([release]);
  });

  it.each(['0', '2', '-1', '1 or 2', '1.0', 'I choose 1', '<tool_call>1</tool_call>'])(
    'ignores an unusable routing response (%s)', async verdict => {
      expect(await setup('Please shorten it', verdict).run()).toEqual([]);
    },
  );

  it('leaves manual-only instructions out of the classifier', async () => {
    const manual = { ...release, triggers: [] };
    const { run, chat } = setup('Write release notes', '1', [manual]);
    expect(await run()).toEqual([]);
    expect(await run([manual.id])).toEqual([manual]);
    expect(chat).not.toHaveBeenCalled();
  });

  it('keeps the pinned instructions on provider failure', async () => {
    const pinned = { ...release, id: 'pinned', triggers: [] };
    const { run, chat } = setup('Please shorten it', '1', [pinned, release]);
    chat.mockRejectedValueOnce(new Error('timed out'));
    expect(await run([pinned.id])).toEqual([pinned]);
    expect(chat).toHaveBeenCalledOnce();
  });
});
