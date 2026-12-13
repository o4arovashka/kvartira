'use strict';
/* Хранилище проектов.
   В облаке — YDB serverless через Document API (совместим с DynamoDB).
   Для тестов и локальной разработки — память процесса (STORE=memory).
   Интерфейс: get(id), create(item), update(id, fields, expectVersion|null, verField='version'), remove(id).
   expectVersion 0 совпадает и с отсутствующим полем-счётчиком.
   create/update бросают {code:'exists'} / {code:'conflict'} при нарушении условия. */

function memoryStore() {
  const m = new Map();
  const clone = (x) => (x ? JSON.parse(JSON.stringify(x)) : null);
  return {
    kind: 'memory',
    async get(id) { return clone(m.get(id)); },
    async create(item) {
      if (m.has(item.id)) throw Object.assign(new Error('exists'), { code: 'exists' });
      m.set(item.id, clone(item));
    },
    async update(id, fields, expectVersion, verField = 'version') {
      const cur = m.get(id);
      if (!cur) throw Object.assign(new Error('not found'), { code: 'notfound' });
      if (expectVersion != null && (cur[verField] ?? 0) !== expectVersion) throw Object.assign(new Error('conflict'), { code: 'conflict' });
      Object.assign(cur, clone(fields));
    },
    async remove(id) { m.delete(id); },
  };
}

function ydbStore() {
  const { DynamoDBClient, CreateTableCommand, DescribeTableCommand } = require('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
  const TABLE = process.env.TABLE || 'projects';
  const client = new DynamoDBClient({
    region: 'ru-central1',
    endpoint: process.env.YDB_DOCAPI_ENDPOINT,
    credentials: { accessKeyId: process.env.YDB_ACCESS_KEY_ID, secretAccessKey: process.env.YDB_SECRET_ACCESS_KEY },
  });
  const doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  let ready = false;

  async function ensureTable() {
    if (ready) return;
    try {
      await client.send(new DescribeTableCommand({ TableName: TABLE }));
    } catch (e) {
      if (e.name !== 'ResourceNotFoundException') throw e;
      await client.send(new CreateTableCommand({
        TableName: TABLE,
        KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
        AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
        BillingMode: 'PAY_PER_REQUEST',
      })).catch((err) => { if (err.name !== 'ResourceInUseException') throw err; });
      for (let i = 0; i < 20; i++) {
        try {
          const d = await client.send(new DescribeTableCommand({ TableName: TABLE }));
          if (!d.Table || !d.Table.TableStatus || d.Table.TableStatus === 'ACTIVE') break;
        } catch (_) { /* ещё создаётся */ }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    ready = true;
  }
  const cond = (e) => e && ['ConditionalCheckFailedException', 'TransactionCanceledException', 'TransactionConflictException'].includes(e.name);

  return {
    kind: 'ydb',
    async get(id) {
      await ensureTable();
      const r = await doc.send(new GetCommand({ TableName: TABLE, Key: { id }, ConsistentRead: true }));
      return r.Item || null;
    },
    async create(item) {
      await ensureTable();
      try {
        await doc.send(new PutCommand({ TableName: TABLE, Item: item, ConditionExpression: 'attribute_not_exists(#id)', ExpressionAttributeNames: { '#id': 'id' } }));
      } catch (e) {
        if (cond(e)) throw Object.assign(new Error('exists'), { code: 'exists' });
        throw e;
      }
    },
    async update(id, fields, expectVersion, verField = 'version') {
      await ensureTable();
      const names = { '#id': 'id' }, values = {}, sets = [];
      Object.entries(fields).forEach(([k, v], i) => { names['#f' + i] = k; values[':f' + i] = v; sets.push(`#f${i} = :f${i}`); });
      let condition = 'attribute_exists(#id)';
      if (expectVersion != null) {
        names['#ver'] = verField; values[':ev'] = expectVersion;
        condition += expectVersion === 0 ? ' AND (attribute_not_exists(#ver) OR #ver = :ev)' : ' AND #ver = :ev';
      }
      try {
        await doc.send(new UpdateCommand({ TableName: TABLE, Key: { id }, UpdateExpression: 'SET ' + sets.join(', '),
          ConditionExpression: condition, ExpressionAttributeNames: names, ExpressionAttributeValues: values }));
      } catch (e) {
        if (cond(e)) throw Object.assign(new Error('conflict'), { code: 'conflict' });
        throw e;
      }
    },
    async remove(id) {
      await ensureTable();
      await doc.send(new DeleteCommand({ TableName: TABLE, Key: { id } }));
    },
  };
}

module.exports = { memoryStore, ydbStore };
