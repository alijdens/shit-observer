import { request } from 'node:http';

export interface AccessRequest {
  id: string;
  number: number;
  review: string;
  path: string;
  approval_url: string;
}

// Calls the shared daemon's local API at apiPath, as `shit access` does, and returns the JSON it answers with 200.
function call<T>(method: string, apiPath: string, body?: object): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: process.env.SHIT_E2E_SOCKET, path: apiPath, method, headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => (res.statusCode === 200 ? resolve(JSON.parse(text)) : reject(new Error(`${apiPath}: ${res.statusCode} ${text}`))));
      },
    );
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

// The request waiting for the owner's answer on the file at path of review, as the owner sees it.
export async function waitingRequest(review: string, path: string): Promise<AccessRequest> {
  const { requests } = await call<{ requests: AccessRequest[] }>('GET', '/access');
  const r = requests.find((r) => r.review === review && r.path === path);
  if (!r) throw new Error(`no request waits for ${path} in review ${review}`);
  return r;
}

// Answers the request with id as the owner does where the agent runs.
export function answerAccess(answer: 'approve' | 'deny', id: string): Promise<AccessRequest> {
  return call('POST', `/access/${answer}`, { id });
}
