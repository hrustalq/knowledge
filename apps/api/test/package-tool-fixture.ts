import { SkillPackageFilesService } from '../src/skill-packages/skill-package-files.service.js';

const installationId = 'docs';
const from = 'references/nested.md';
const path = '../templates/brief.md';
export const resourceCalls = [
  { name: 'load_skill', args: { installationId }, match: 'skill_inventory' },
  { name: 'list_skill_files', args: { installationId }, match: from },
  { name: 'read_skill_file', args: { installationId, path: from }, match: path },
  { name: 'read_skill_file', args: { installationId, path, from }, match: 'Template body' },
];

const manifest = [from, 'templates/brief.md'].map(path => ({ path, size: 50, mediaType: 'text/markdown' }));
export const packageFiles = {
  manifest,
  verify: async (_context: unknown, _id: string, pin: object) => ({ ...pin, files: manifest, target: { kind: 'workspace' } }),
  service(resolver: unknown) {
    const readFile = async (id: string, _version: string, name: string) =>
      Buffer.from(name === from ? '[template](' + path + ')' : 'Template body ' + id);
    return new SkillPackageFilesService(resolver as never, {} as never, { readFile } as never);
  },
};
