'use strict';

// 表示側 (ブラウザ) からの「表示済み地震」通知を ingest へ中継する。
// ブラウザは capture サーバーと同 origin しか叩けないため。
function proxyDisplayedEarthquake(request, response) {
  const ingestUrl = process.env.ATLAS_INGEST_URL || 'http://127.0.0.1:8765';
  const chunks = [];
  let size = 0;
  request.on('data', (chunk) => {
    size += chunk.length;
    if (size > 128 * 1024) request.destroy();
    else chunks.push(chunk);
  });
  request.on('end', async () => {
    try {
      const result = await fetch(`${ingestUrl}/displayed-earthquakes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.concat(chunks),
      });
      response.writeHead(result.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(await result.text());
    } catch (error) {
      response.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ accepted: false, error: error.message }));
    }
  });
  request.on('error', () => {
    if (!response.headersSent) response.writeHead(400);
    response.end();
  });
}

module.exports = { proxyDisplayedEarthquake };
