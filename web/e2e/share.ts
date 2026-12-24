import { request } from 'node:http';

// Posts body to the shared daemon's local API at apiPath, and returns the JSON it answers with 201.
function post(apiPath: string, body: object): Promise<Record<string, string | number>> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: process.env.SHIT_E2E_SOCKET, path: apiPath, method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => (res.statusCode === 201 ? resolve(JSON.parse(text)) : reject(new Error(`${apiPath}: ${res.statusCode} ${text}`))));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

// Shares the doc at name in the working directory work through the shared daemon's local API, as an
// agent does, and returns the review's handle. The agent connection is never attached, so the review
// stays open.
export async function share(work: string, name: string): Promise<string> {
  const { connection } = await post('/agents', {});
  const { handle } = await post('/reviews', { working_dir: work, path: name, agent_connection: connection });
  return String(handle);
}

// Replies in a thread as the agent does, and returns the comment's id, which `shit reply` doesn't print.
export async function agentReply(review: string, thread: string, text: string): Promise<string> {
  const { id } = await post(`/reviews/${review}/threads/${thread}/comments`, { text });
  return String(id);
}
