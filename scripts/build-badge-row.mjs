#!/usr/bin/env node
/* global fetch, console */
// 把 README 顶部的多个徽章合并成一张 SVG（badges/row.svg、badges/en/row.svg）。
//
// 背景：DSH 插件概述页的 Markdown 渲染器会把每张图片都当作块级元素，
// 多个图片徽章会每个占一行；合并成单张图片后，GitHub 与 DSH 概述页都显示为一行。
// 用法（在仓库根目录）：node scripts/build-badge-row.mjs
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const GAP = 4;
const HEIGHT = 20;

const SOURCES = {
  npm: 'https://img.shields.io/npm/v/@wanziya/dsh-tunnel?label=npm&color=blue',
  ci: 'https://github.com/luchiwanzi/dsh-tunnel/actions/workflows/ci.yml/badge.svg?branch=main',
  platform: 'https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6',
  license: 'https://img.shields.io/badge/license-MIT-green',
};

const LOCALES = {
  zh: {
    week: 'https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fapi.npmjs.org%2Fdownloads%2Fpoint%2Flast-week%2F%40wanziya%2Fdsh-tunnel&query=%24.downloads&label=%E6%9C%80%E8%BF%91%E4%B8%80%E5%91%A8&color=orange',
    total: 'badges/total.svg',
    row: 'badges/row.svg',
  },
  en: {
    week: 'https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fapi.npmjs.org%2Fdownloads%2Fpoint%2Flast-week%2F%40wanziya%2Fdsh-tunnel&query=%24.downloads&label=last+week&color=orange',
    total: 'badges/en/total.svg',
    row: 'badges/en/row.svg',
  },
};

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'dsh-tunnel-badge-row' } });
  if (!res.ok) throw new Error(`fetch ${url} -> HTTP ${res.status}`);
  return res.text();
}

function parseBadge(svg, source) {
  const match = /^<svg\b([^>]*)>([\s\S]*)<\/svg>\s*$/.exec(svg.trim());
  if (!match) throw new Error(`not an SVG: ${source}`);
  const attrs = match[1];
  const width = Number((/\bwidth="([\d.]+)"/.exec(attrs) || [])[1]);
  const height = Number((/\bheight="([\d.]+)"/.exec(attrs) || [])[1] ?? HEIGHT);
  if (!Number.isFinite(width) || width <= 0) throw new Error(`SVG without numeric width: ${source}`);
  const label = (/aria-label="([^"]*)"/.exec(attrs) || /<title>([^<]*)<\/title>/.exec(match[2]) || [])[1] ?? '';
  return { width, height, inner: match[2], label };
}

function namespaceIds(inner, prefix) {
  const ids = new Set();
  for (const match of inner.matchAll(/\bid="([^"]+)"/g)) ids.add(match[1]);
  let out = inner;
  for (const id of ids) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\bid="${escaped}"`, 'g'), `id="${prefix}${id}"`);
    out = out.replace(new RegExp(`url\\(#${escaped}\\)`, 'g'), `url(#${prefix}${id})`);
    out = out.replace(new RegExp(`href="#${escaped}"`, 'g'), `href="#${prefix}${id}"`);
  }
  return out;
}

function composeRow(parts) {
  const height = Math.max(...parts.map((part) => part.height));
  let x = 0;
  let body = '';
  parts.forEach((part, index) => {
    const y = (height - part.height) / 2;
    body += `<g transform="translate(${x},${y})">${namespaceIds(part.inner, `b${index}-`)}</g>`;
    x += part.width + (index === parts.length - 1 ? 0 : GAP);
  });
  const label = parts.map((part) => part.label).filter(Boolean).join(' · ');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${x}" height="${height}" viewBox="0 0 ${x} ${height}" role="img" aria-label="${label}">\n${body}\n</svg>\n`;
}

function escapeAttr(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

async function buildLocale(locale) {
  const { week, total, row } = LOCALES[locale];
  const [npmSvg, ciSvg, platformSvg, weekSvg, totalSvg, licenseSvg] = await Promise.all([
    fetchText(SOURCES.npm),
    fetchText(SOURCES.ci),
    fetchText(SOURCES.platform),
    fetchText(week),
    readFile(path.join(ROOT, total), 'utf8'),
    fetchText(SOURCES.license),
  ]);
  const parts = [
    parseBadge(npmSvg, SOURCES.npm),
    parseBadge(ciSvg, SOURCES.ci),
    parseBadge(platformSvg, SOURCES.platform),
    parseBadge(weekSvg, week),
    parseBadge(totalSvg, total),
    parseBadge(licenseSvg, SOURCES.license),
  ].map((part) => ({ ...part, label: escapeAttr(part.label) }));
  const svg = composeRow(parts);
  await writeFile(path.join(ROOT, row), svg, 'utf8');
  return { row, width: parts.reduce((sum, part) => sum + part.width, 0) + GAP * (parts.length - 1) };
}

for (const locale of Object.keys(LOCALES)) {
  const result = await buildLocale(locale);
  console.log(`已生成 ${result.row}（宽 ${result.width}px）`);
}
