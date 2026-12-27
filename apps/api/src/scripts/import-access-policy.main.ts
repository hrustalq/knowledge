/** Offline upgrade only. Feed the former API's validated settings on stdin. */
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { importAccessPolicy } from './import-access-policy.js';

const snapshot: unknown = JSON.parse(readFileSync(0, 'utf8'));
const prisma = new PrismaClient();
try {
  const saved = await prisma.$transaction(tx => importAccessPolicy(tx, snapshot));
  console.log(JSON.stringify(saved));
} finally {
  await prisma.$disconnect();
}
