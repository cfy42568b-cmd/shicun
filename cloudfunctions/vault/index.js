const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const records = db.collection('shicun_records');

function text(value, max, required = true) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new Error('内容为空或超出长度限制');
  }
  return value.trim();
}

function validId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(value)) throw new Error('记录编号无效');
  return value;
}

function calendarDate(value) {
  const date = text(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期无效');
  const parsed = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) throw new Error('日期无效');
  return date;
}

exports.main = async (event = {}) => {
  const { OPENID: owner, APPID, ENV } = cloud.getWXContext();
  if (!owner || !APPID) return { error: '请从微信小程序登录' };

  const { action, kind } = event;
  if (action === 'identity') return { owner };
  if (!['folder', 'note', 'photo', 'event'].includes(kind)) return { error: '记录类型无效' };

  async function belongs(id, type) {
    const response = await records.where({ _id: validId(id), owner, kind: type }).limit(1).get();
    if (!response.data.length) throw new Error('记录不存在或无权访问');
    return response.data[0];
  }

  try {
    if (action === 'list') {
      const pageSize = kind === 'note' ? 4 : 24;
      const query = { owner, kind };
      if ((kind === 'note' || kind === 'photo') && event.folder) {
        query.folder = (await belongs(event.folder, 'folder'))._id;
      }
      if (event.month && kind === 'event') {
        const first = calendarDate(event.month + '-01');
        const end = new Date(first + 'T00:00:00Z');
        end.setUTCMonth(end.getUTCMonth() + 1);
        query.date = db.command.gte(first).and(db.command.lt(end.toISOString().slice(0, 10)));
      }
      if (event.after) query._id = db.command.gt(validId(event.after));
      const { data } = await records.where(query).orderBy('_id', 'asc').limit(pageSize + 1).get();
      const items = data.slice(0, pageSize).map(({ owner: ignored, ...item }) => item);
      return { items, next: data.length > pageSize ? items[pageSize - 1]._id : '' };
    }

    if (kind === 'folder' && action === 'prepareDelete') {
      const folder = await belongs(event.id, 'folder');
      await records.where({ _id: folder._id, owner, kind }).update({ data: { deleting: true } });
      return { ok: true };
    }

    if (kind === 'folder' && action === 'finishDelete') {
      const folder = await belongs(event.id, 'folder');
      if (!folder.deleting) return { error: '请先确认删除内容夹' };
      const children = { owner, folder: folder._id };
      const pictures = await records.where({ ...children, kind: 'photo' }).limit(1).get();
      if (pictures.data.length) return { error: '还有照片未删除，请重试' };
      const { data: notes } = await records.where({ ...children, kind: 'note' }).field({ _id: true }).limit(20).get();
      if (notes.length) {
        await records.where({ ...children, kind: 'note', _id: db.command.in(notes.map(note => note._id)) }).remove();
        return { done: false };
      }
      await records.where({ _id: folder._id, owner, kind, deleting: true }).remove();
      return { done: true };
    }

    if (action === 'remove' && ['note', 'event', 'photo'].includes(kind)) {
      await belongs(event.id, kind);
      await records.where({ _id: event.id, owner, kind }).remove();
      return { ok: true };
    }

    if (action !== 'save') return { error: '操作无效' };
    const input = event.input || {};
    const previous = event.id ? await belongs(event.id, kind) : null;
    let fields;
    switch (kind) {
      case 'folder':
        fields = { name: text(input.name, 60) };
        break;
      case 'note':
        fields = {
          folder: previous ? previous.folder : (await belongs(input.folder, 'folder'))._id,
          title: text(input.title ?? '', 100, false),
          body: text(input.body, 50000)
        };
        break;
      case 'photo': {
        if (previous) return { error: '照片记录不可覆盖' };
        const folder = (await belongs(input.folder, 'folder'))._id;
        const fileID = text(input.fileID, 512);
        const match = /^cloud:\/\/([^/]+)\/private\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|gif|webp|heic|heif|bmp))$/i.exec(fileID);
        if (!match || match[2] !== owner || match[3] !== folder ||
            !(match[1] === ENV || match[1].startsWith(ENV + '.'))) {
          return { error: '照片路径无效' };
        }
        fields = { folder, fileID };
        break;
      }
      case 'event': {
        const time = text(input.time || '', 5, false);
        if (time && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('时间无效');
        fields = { name: text(input.name, 100), date: calendarDate(input.date), time };
        break;
      }
    }
    const updated = Date.now();
    if (previous) {
      const { stats } = await records.where({ _id: previous._id, owner, kind }).update({ data: { ...fields, updated } });
      if (!stats.updated) return { error: '原记录已不存在' };
      return { id: previous._id };
    }
    const data = { ...fields, owner, kind, updated };
    const result = fields.folder
      ? await db.runTransaction(async transaction => {
        const collection = transaction.collection('shicun_records');
        const parent = collection.doc(fields.folder);
        const { data: folder } = await parent.get();
        if (!folder || folder.owner !== owner || folder.kind !== 'folder' || folder.deleting) {
          throw new Error('此内容夹正在删除或已不存在');
        }
        await parent.update({ data: { itemRevision: db.command.inc(1) } });
        return collection.add({ data });
      })
      : await records.add({ data });
    return { id: result._id };
  } catch (error) {
    const message = error && error.message;
    if (['记录编号无效', '记录不存在或无权访问', '内容为空或超出长度限制', '日期无效', '时间无效', '此内容夹正在删除或已不存在'].includes(message)) {
      return { error: message };
    }
    return { error: '云端操作失败，请检查云开发配置或稍后重试' };
  }
};