import { randomUUID } from 'node:crypto';
import {
  Api,
  Data,
  Headers,
  Params,
  Post,
  Query,
} from '@modern-js/plugin-bff/server';
import { useHonoContext } from '@modern-js/server-runtime';
import { z } from 'zod';

export default async (input?: { query?: { personalized?: string } }) => {
  const personalized = input?.query?.personalized === '1';
  return {
    message: personalized
      ? `Welcome, visitor ${randomUUID()}!`
      : 'Hello get bff-api-app',
  };
};

export const post = async () => {
  return {
    message: 'Hello post bff-api-app',
  };
};

const QuerySchema = z.object({
  user: z.string().email(),
});

const DataSchema = z.object({
  info: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
});

const ParamsSchema = z.object({
  id: z.string(),
});

const HeadersSchema = z.object({
  'x-header': z.string(),
});

export const postHello = Api(
  Post('/hello/:id'),
  Params(ParamsSchema),
  Query(QuerySchema),
  Data(DataSchema),
  Headers(HeadersSchema),
  async ({ query, data, params, headers }) => {
    useHonoContext();
    return {
      params,
      query,
      data,
      headers,
    };
  },
);
