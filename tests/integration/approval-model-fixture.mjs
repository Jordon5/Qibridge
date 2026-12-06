import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function createApprovalModel(profile, marker, { question = false } = {}) {
  const fixture = { toolCalls: 0, results: 0, failure: null };
  let resume;
  const handoff = new Promise(resolve => { resume = resolve; });
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const input = JSON.parse(Buffer.concat(chunks));
      if (question) fixture.skillDelivered ||= input.messages.some(message => JSON.stringify(message.content).includes('QIBRIDGE_SKILL_FIXTURE_INSTRUCTIONS'));
      const tool = input.tools?.find(item => question ? item.function?.name === 'ask_user_question' : item.function?.name === 'pwsh' && item.function?.parameters?.properties?.sandbox_permissions);
      const result = input.messages.find(message => message.role === 'tool' && message.tool_call_id === 'call_qibridge_fixture');
      const common = { id: 'chatcmpl-qibridge-fixture', object: 'chat.completion.chunk', created: 1, model: input.model };
      function send(delta, finish_reason = null) {
        res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      }
      if (!result && !tool) throw new Error(`Expected fixture tool, received ${input.tools?.map(item => item.function?.name).join(', ')}`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      send({ role: 'assistant' });
      if (result) {
        fixture.results++;
        fixture.toolResult = result.content;
        await handoff;
        send({ content: 'QIBRIDGE_APPROVAL_FIXTURE_FINISHED' });
        send({}, 'stop');
      } else {
        fixture.toolCalls++;
        const args = question ? { questions: [{ id: 'mode', question: 'Choose a fixture option', options: [{ label: 'Alpha', description: 'First option' }, { label: 'Beta', description: 'Second option' }] }] } : {
          description: 'Append isolated integration test marker',
          command: `Add-Content -LiteralPath '${marker.replaceAll("'", "''")}' -Value approved-once`,
          sandbox_permissions: 'danger-full-access', justification: 'Write one marker inside the disposable test directory.'
        };
        send({ tool_calls: [{ index: 0, id: 'call_qibridge_fixture', type: 'function', function: { name: tool.function.name, arguments: JSON.stringify(args) } }] });
        send({}, 'tool_calls');
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      fixture.failure = error.message;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  const settings = join(profile, 'profiles', 'web');
  await mkdir(settings, { recursive: true });
  await writeFile(join(settings, 'cordis.patch.yml'), `- id: llm-pi-ai
  config:
    providers:
      qibridge-fixture:
        apiKeyEnv: QIBRIDGE_FIXTURE_MODEL_KEY
        api: openai-completions
        baseURL: ${baseURL}
        models:
          - id: approval-fixture
`);
  return Object.assign(fixture, { resume, close: () => { resume(); server.closeAllConnections(); server.close(); } });
}
