/** Run with the API's environment on a trusted terminal. Only stdout receives the link. */
import { parseArgs } from 'node:util';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { issueAdminLink } from '../auth/admin-setup.js';
import { validateEnv } from '../config/env.js';

const { values } = parseArgs({ options: { email: { type: 'string' } } });
const config = new ConfigService(validateEnv(process.env));
const prisma = new PrismaClient();
try {
  const link = await prisma.$transaction(tx => issueAdminLink(tx, config, values.email ?? ''));
  console.log(link);
} finally {
  await prisma.$disconnect();
}
