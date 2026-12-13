#!/usr/bin/env node
/**
 * Robô Automático de Publicação Meta (Instagram Feed/Stories + Facebook Stories)
 * Executado via GitHub Actions (10 crons estratégicos/dia + workflow_dispatch).
 * Lê todos os arquivos queue/*-schedule.json e publica itens pendentes cujo horário chegou.
 */
import fs from 'node:fs';
import path from 'node:path';

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';
const META_ACCESS_TOKEN = String(process.env.META_ACCESS_TOKEN || '').trim();
const META_IG_USER_ID = String(process.env.META_IG_USER_ID || '').trim();
const META_FB_PAGE_ID = String(process.env.META_FB_PAGE_ID || '').trim();
const MAX_DELAY_SECONDS = Number(process.env.MAX_DELAY_SECONDS || 24 * 3600); // Janela de tolerância de 24h
const EARLY_GRACE_SECONDS = 180; // Margem de 3 minutos antes do horário agendado

if (!META_ACCESS_TOKEN) {
  console.error('❌ META_ACCESS_TOKEN ausente nos GitHub Actions Secrets.');
  process.exit(1);
}

async function graphRequest(endpoint, method = 'GET', bodyObj = null) {
  const url = endpoint.startsWith('http') ? endpoint : `${GRAPH_BASE}${endpoint}`;
  const opts = { method, headers: {} };
  if (bodyObj !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(bodyObj);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data?.error?.message || `Erro Graph API HTTP ${res.status}`);
  }
  return data;
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForIgContainer(containerId, token) {
  for (let i = 0; i < 20; i++) {
    const st = await graphRequest(
      `/${encodeURIComponent(containerId)}?fields=status_code,status&access_token=${encodeURIComponent(token)}`
    );
    const code = String(st.status_code || '').toUpperCase();
    if (!code || code === 'FINISHED' || code === 'PUBLISHED') return;
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new Error(`Container IG falhou: ${st.status || code}`);
    }
    await sleep(2500);
  }
  throw new Error('Tempo esgotado aguardando processamento do container no Instagram.');
}

async function publishIgFeed(item) {
  if (!META_IG_USER_ID) throw new Error('META_IG_USER_ID ausente nos Secrets.');
  const urls = Array.isArray(item.imageUrls) ? item.imageUrls : [];
  if (urls.length === 0) throw new Error('Item sem imageUrls.');

  let creationId = '';
  if (urls.length === 1) {
    const c = await graphRequest(`/${encodeURIComponent(META_IG_USER_ID)}/media`, 'POST', {
      image_url: urls[0],
      caption: item.caption || '',
      access_token: META_ACCESS_TOKEN
    });
    creationId = c.id;
    await waitForIgContainer(creationId, META_ACCESS_TOKEN);
  } else {
    const childIds = [];
    for (const url of urls) {
      const child = await graphRequest(`/${encodeURIComponent(META_IG_USER_ID)}/media`, 'POST', {
        image_url: url,
        is_carousel_item: true,
        access_token: META_ACCESS_TOKEN
      });
      await waitForIgContainer(child.id, META_ACCESS_TOKEN);
      childIds.push(child.id);
    }
    const parent = await graphRequest(`/${encodeURIComponent(META_IG_USER_ID)}/media`, 'POST', {
      media_type: 'CAROUSEL',
      children: childIds,
      caption: item.caption || '',
      access_token: META_ACCESS_TOKEN
    });
    creationId = parent.id;
    await waitForIgContainer(creationId, META_ACCESS_TOKEN);
  }

  const pub = await graphRequest(`/${encodeURIComponent(META_IG_USER_ID)}/media_publish`, 'POST', {
    creation_id: creationId,
    access_token: META_ACCESS_TOKEN
  });
  return pub.id;
}

async function publishIgStory(item) {
  if (!META_IG_USER_ID) throw new Error('META_IG_USER_ID ausente nos Secrets.');
  const url = item.imageUrls?.[0];
  if (!url) throw new Error('Item Story sem imageUrls[0].');
  const c = await graphRequest(`/${encodeURIComponent(META_IG_USER_ID)}/media`, 'POST', {
    image_url: url,
    media_type: 'STORIES',
    access_token: META_ACCESS_TOKEN
  });
  await waitForIgContainer(c.id, META_ACCESS_TOKEN);
  const pub = await graphRequest(`/${encodeURIComponent(META_IG_USER_ID)}/media_publish`, 'POST', {
    creation_id: c.id,
    access_token: META_ACCESS_TOKEN
  });
  return pub.id;
}

let cachedPageToken = null;
async function getPageToken() {
  if (cachedPageToken) return cachedPageToken;
  if (!META_FB_PAGE_ID) throw new Error('META_FB_PAGE_ID ausente nos Secrets.');
  const res = await graphRequest(
    `/${encodeURIComponent(META_FB_PAGE_ID)}?fields=access_token&access_token=${encodeURIComponent(META_ACCESS_TOKEN)}`
  );
  if (!res.access_token) throw new Error('Não foi possível obter Page Access Token.');
  cachedPageToken = res.access_token;
  return cachedPageToken;
}

async function publishFbStory(item) {
  const pageToken = await getPageToken();
  const url = item.imageUrls?.[0];
  if (!url) throw new Error('Item FB Story sem imageUrls[0].');
  const up = await graphRequest(`/${encodeURIComponent(META_FB_PAGE_ID)}/photos`, 'POST', {
    url,
    published: false,
    access_token: pageToken
  });
  const st = await graphRequest(`/${encodeURIComponent(META_FB_PAGE_ID)}/photo_stories`, 'POST', {
    photo_id: up.id,
    access_token: pageToken
  });
  return st.post_id || st.id || up.id;
}

async function main() {
  const queueDir = path.resolve('queue');
  if (!fs.existsSync(queueDir)) {
    console.log('ℹ️ Pasta queue/ ainda não existe. Nada para publicar.');
    return;
  }

  const files = fs.readdirSync(queueDir).filter((f) => f.endsWith('-schedule.json'));
  const nowUnix = Math.floor(Date.now() / 1000);
  console.log(`🕒 Verificando fila em ${new Date().toISOString()} (unix=${nowUnix})...`);

  for (const file of files) {
    const fullPath = path.join(queueDir, file);
    const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const items = Array.isArray(data.items) ? data.items : [];
    let changed = false;

    for (const item of items) {
      if (item.status !== 'pending') continue;
      const targetUnix = Number(item.scheduledUnix || Math.floor(Date.parse(item.scheduledAt) / 1000));
      if (!Number.isFinite(targetUnix)) continue;

      if (nowUnix + EARLY_GRACE_SECONDS < targetUnix) continue;

      if (nowUnix - targetUnix > MAX_DELAY_SECONDS) {
        const hours = Math.round(MAX_DELAY_SECONDS / 3600);
        item.status = 'expired';
        item.lastError = `Janela de ${hours}h ultrapassada — cancelado por segurança para não postar fora de hora.`;
        item.updatedAt = new Date().toISOString();
        changed = true;
        console.log(`⚠️ Expirado: ${item.id}`);
        continue;
      }

      console.log(`🚀 Publicando [${item.channel}] ${item.title} (agendado para ${item.scheduledAt})...`);
      try {
        let metaId = '';
        if (item.channel === 'ig_feed') {
          metaId = await publishIgFeed(item);
        } else if (item.channel === 'ig_story') {
          metaId = await publishIgStory(item);
        } else if (item.channel === 'fb_story') {
          metaId = await publishFbStory(item);
        } else {
          throw new Error(`Canal desconhecido: ${item.channel}`);
        }
        item.status = 'published';
        item.metaId = metaId;
        item.publishedAt = new Date().toISOString();
        item.lastError = null;
        item.updatedAt = new Date().toISOString();
        changed = true;
        console.log(`✅ Publicado com sucesso! metaId=${metaId}`);
        await sleep(1500);
      } catch (err) {
        item.attempts = Number(item.attempts || 0) + 1;
        item.lastError = err.message;
        item.updatedAt = new Date().toISOString();
        if (item.attempts >= 5) {
          item.status = 'error';
        }
        changed = true;
        console.error(`❌ Erro ao publicar ${item.id}: ${err.message}`);
      }
    }

    if (changed) {
      data.updatedAt = new Date().toISOString();
      fs.writeFileSync(fullPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
      console.log(`💾 Fila atualizada: ${file}`);
    }
  }
}

main().catch((err) => {
  console.error('❌ Erro fatal:', err);
  process.exit(1);
});
