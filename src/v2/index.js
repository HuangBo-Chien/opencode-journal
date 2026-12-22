import { existsSync } from 'node:fs';
import { join, parse } from 'node:path';
import { tool } from '@opencode-ai/plugin/tool';
import JournalPlugin from '../index.mjs';

export default {
  id: 'opencode-journal',

  async setup(ctx) {
    const { directory, project } = ctx.location;
    // V1 used the volume root for locations outside a versioned worktree.
    const hasVcs = existsSync(join(project.directory, '.git')) || existsSync(join(project.directory, '.hg'));
    const worktree = hasVcs ? project.directory : parse(directory).root;
    const journal = await JournalPlugin({ worktree, directory }, ctx.options);
    if (!journal.tool) return;

    const definitions = Object.entries(journal.tool).map(([name, definition]) => {
      const schema = tool.schema.object(definition.args);
      const { $schema, ...input } = tool.schema.toJSONSchema(schema, { target: 'draft-7' });
      return {
        name,
        description: definition.description,
        input,
        options: { codemode: false },
        async execute(args, context) {
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: 'tool', messageID: context.messageID, id: context.id },
            action: name,
            resources: ['*'],
            save: ['*'],
          });
          return { content: await definition.execute(args, context) };
        },
      };
    });

    await ctx.tool.transform(editor => {
      for (const definition of definitions) editor.add(definition);
    });
    await ctx.session.hook('context', async event => {
      const output = { system: [] };
      await journal['experimental.chat.system.transform']({}, output);
      for (const text of output.system) event.system.push({ type: 'text', text });
    });
  },
};

