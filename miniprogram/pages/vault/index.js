const environment = require('../../environment');

function dayString(date) {
  const pad = value => String(value).padStart(2, '0');
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
}

function monthStart(value, delta = 0) {
  const [year, month] = value.split('-').map(Number);
  return new Date(year, month - 1 + delta, 1);
}

async function api(action, kind, options = {}) {
  if (!environment || !wx.cloud) throw new Error('请先配置微信云开发环境');
  const { result } = await wx.cloud.callFunction({ name: 'vault', data: { action, kind, ...options } });
  if (!result || result.error) throw new Error(result?.error || '服务暂不可用');
  return result;
}

async function all(kind, options = {}) {
  const items = [];
  let after = '';
  do {
    const page = await api('list', kind, { ...options, after });
    items.push(...page.items);
    after = page.next;
  } while (after);
  return items;
}

function formatExport(folders, notes, events) {
  const grouped = new Map();
  notes.forEach(note => {
    if (!grouped.has(note.folder)) grouped.set(note.folder, []);
    grouped.get(note.folder).push(note);
  });
  const lines = ['拾存文字资料', '导出日期：' + dayString(new Date()), '', '内容夹与备忘录'];
  if (!folders.length) lines.push('暂无内容夹');
  folders.forEach(folder => {
    lines.push('', '【' + folder.name + '】');
    const items = grouped.get(folder._id) || [];
    if (!items.length) lines.push('暂无备忘录');
    items.forEach(note => {
      if (note.title) lines.push(note.title);
      lines.push(note.body, '');
    });
  });
  lines.push('', '日程');
  if (!events.length) lines.push('暂无日程');
  events.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
  events.forEach(event => lines.push(event.date + ' ' + (event.time || '全天') + '  ' + event.name));
  return lines.join('\n');
}

const today = dayString(new Date());
const emptyLists = { folders: [], notes: [], photos: [], events: [] };

Page({
  data: {
    tab: 'home', folder: null, folderLoading: false, busy: false, error: '', progress: '', exportReady: false, exportFileReady: false, exportMessage: '',
    configured: Boolean(environment), selectingPhotos: false, selectedPhotos: {}, selectedPhotoCount: 0, ...emptyLists, cursors: {}, selected: today,
    month: today.slice(0, 7), monthLabel: '', selectedLabel: '', days: [], dayEvents: [], editor: null,
    tabs: [{ key: 'home', label: '内容夹' }, { key: 'calendar', label: '日程' }, { key: 'profile', label: '我的' }],
    weekdays: ['一', '二', '三', '四', '五', '六', '日']
  },

  onLoad() {
    this.showCalendar([]);
    if (environment) this.reload();
  },

  async onPullDownRefresh() {
    try { await this.reload(); } finally { wx.stopPullDownRefresh(); }
  },

  async run(task) {
    if (this.data.busy || (this.data.tab === 'home' && this.data.folderLoading)) return;
    this.setData({ busy: true, error: '' });
    try {
      await task();
    } catch (error) {
      this.setData({ error: error instanceof Error ? error.message : '操作失败，请检查网络并重试' });
    } finally {
      this.setData({ busy: false, progress: '' });
    }
  },

  reload() {
    return this.run(() => this.refresh());
  },

  async refresh() {
    const { tab, folder, month } = this.data;
    if (tab === 'home') {
      if (folder) {
        await Promise.all([this.loadPage('note'), this.loadPage('photo')]);
      } else {
        await this.loadPage('folder');
      }
    }
    if (tab === 'home') this.homeReady = true;
    if (tab === 'calendar') await this.loadCalendar(month, true);
  },

  async loadPage(kind, append = false, request = null) {
    const listName = kind === 'photo' ? 'photos' : kind + 's';
    const { folder, cursors } = this.data;
    const { items, next } = await api('list', kind, {
      folder: folder?._id, after: append ? cursors[kind] : ''
    });
    const current = () => !request || this.folderRequest === request;
    if (!current()) return;
    if (kind === 'note') items.forEach(note => { note.preview = note.body.slice(0, 240); });
    if (kind === 'photo' && items.length) {
      const response = await wx.cloud.getTempFileURL({ fileList: items.map(item => item.fileID) });
      const urls = new Map(response.fileList.filter(file => file.status === 0).map(file => [file.fileID, file.tempFileURL]));
      items.forEach(item => { item.url = urls.get(item.fileID) || ''; });
      if (!current()) return;
    }
    this.setData({
      [listName]: append ? this.data[listName].concat(items) : items,
      ['cursors.' + kind]: next
    });
  },

  more(e) {
    return this.run(() => this.loadPage(e.currentTarget.dataset.kind, true));
  },

  navigate(e) {
    if (this.data.busy || this.data.editor) return;
    const tab = e.currentTarget.dataset.tab;
    if (tab === this.data.tab) return;
    this.setData({ tab, error: '' });
    if (!environment) return;
    if (tab === 'home' && !this.homeReady) return this.reload();
    if (tab === 'calendar' && this.calendarLoaded !== this.data.month) {
      return this.loadCalendar(this.data.month).catch(error => {
        if (this.data.tab === 'calendar') this.setData({ error: error.message || '日程加载失败，请刷新重试' });
      });
    }
  },

  openFolder(e) {
    if (this.data.busy) return;
    const folder = this.data.folders.find(item => item._id === e.currentTarget.dataset.id);
    if (!folder) return;
    const cached = this.folderCache?.get(folder._id);
    const useCache = cached && Date.now() - cached.time < 90000;
    const request = {};
    this.folderRequest = request;
    this.clearPhotoSelection();
    this.setData({
      folder, error: '', folderLoading: !useCache,
      notes: useCache ? cached.notes : [], photos: useCache ? cached.photos : [],
      'cursors.note': useCache ? cached.noteCursor : '',
      'cursors.photo': useCache ? cached.photoCursor : ''
    }, () => {
      if (!useCache && this.folderRequest === request) this.loadOpenedFolder(request);
    });
  },

  async loadOpenedFolder(request) {
    const results = await Promise.allSettled([
      this.loadPage('note', false, request),
      this.loadPage('photo', false, request)
    ]);
    if (this.folderRequest !== request) return;
    const failed = results.some(result => result.status === 'rejected');
    this.setData({ folderLoading: false, error: failed ? '部分内容加载失败，请刷新重试' : '' });
  },

  back() {
    if (this.data.busy) return;
    const { folder, folderLoading, notes, photos, cursors } = this.data;
    if (folder && !folderLoading && !this.data.error) {
      if (!this.folderCache) this.folderCache = new Map();
      this.folderCache.delete(folder._id);
      this.folderCache.set(folder._id, {
        time: Date.now(), notes: notes.slice(0, 4), photos: photos.slice(0, 24),
        noteCursor: notes.length > 4 ? notes[3]._id : cursors.note,
        photoCursor: photos.length > 24 ? photos[23]._id : cursors.photo
      });
      if (this.folderCache.size > 3) this.folderCache.delete(this.folderCache.keys().next().value);
    }
    this.folderRequest = null;
    this.setData({ folder: null, error: '', folderLoading: false, notes: [], photos: [], 'cursors.note': '', 'cursors.photo': '' });
    this.clearPhotoSelection();
  },

  async loadCalendar(month, force = false) {
    if (this.calendarRequest?.month === month && !force) return this.calendarRequest.promise;
    const request = { month };
    this.calendarRequest = request;
    this.setData({ calendarLoading: true });
    request.promise = all('event', { month }).then(events => {
      if (this.calendarRequest === request && this.data.month === month) {
        this.calendarLoaded = month;
        this.showCalendar(events);
      }
    }).finally(() => {
      if (this.calendarRequest === request) {
        this.calendarRequest = null;
        this.setData({ calendarLoading: false });
      }
    });
    return request.promise;
  },

  showCalendar(events) {
    const { month, selected } = this.data;
    const first = monthStart(month);
    const blanks = (first.getDay() + 6) % 7;
    const count = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    const scheduled = new Set(events.map(item => item.date));
    const days = Array.from({ length: blanks + count }, (_, i) => {
      const number = i + 1 - blanks;
      const date = number > 0 ? month + '-' + String(number).padStart(2, '0') : '';
      return { key: date || 'blank-' + i, number, date, hasEvent: scheduled.has(date) };
    });
    const dayEvents = events.filter(item => item.date === selected).sort((a, b) => a.time.localeCompare(b.time));
    const [year, monthNumber, day] = selected.split('-').map(Number);
    this.setData({
      days, events, dayEvents, monthLabel: year + '年' + monthNumber + '月',
      selectedLabel: monthNumber + '月' + day + '日'
    });
  },

  shiftMonth(e) {
    if (this.data.busy) return;
    const selected = dayString(monthStart(this.data.month, Number(e.currentTarget.dataset.delta)));
    this.calendarLoaded = '';
    this.setData({ month: selected.slice(0, 7), selected });
    this.showCalendar([]);
    if (environment) return this.reload();
  },

  chooseDay(e) {
    this.setData({ selected: e.currentTarget.dataset.date });
    this.showCalendar(this.data.events);
  },

  openEditor(e) {
    if (!environment || this.data.busy || (this.data.tab === 'home' && this.data.folderLoading)) return;
    const { kind, id } = e.currentTarget.dataset;
    const { folder, notes, events, selected } = this.data;
    const existing = id && (kind === 'folder' ? folder : (kind === 'note' ? notes : events).find(item => item._id === id));
    const titles = { folder: ['新建内容夹', '重命名内容夹'], note: ['写备忘录', '编辑备忘录'], event: ['添加日程', '编辑日程'] };
    this.setData({
      error: '',
      editor: {
        kind, id: id || '', label: titles[kind][existing ? 1 : 0],
        name: '', title: '', body: '', date: selected, time: '', ...(existing || {})
      }
    });
  },

  closeEditor() {
    if (!this.data.busy) this.setData({ editor: null, error: '' });
  },

  changeField(e) {
    this.setData({ ['editor.' + e.currentTarget.dataset.field]: e.detail.value });
  },

  clearTime() {
    this.setData({ 'editor.time': '' });
  },

  save() {
    return this.run(async () => {
      const { editor, folder } = this.data;
      const { kind, id, name, title, body, date, time } = editor;
      await api('save', kind, { id, input: { name, title, body, date, time, folder: folder?._id } });
      this.setData({ editor: null });
      if (kind === 'folder' && id) this.setData({ 'folder.name': name.trim() });
      if (kind === 'event') {
        this.setData({ selected: date, month: date.slice(0, 7) });
        this.showCalendar([]);
      }
      await this.refresh();
    });
  },

  remove() {
    return this.run(async () => {
      const choice = await wx.showModal({ title: '删除这条记录？', content: '此操作会删除云端的这条记录。', confirmText: '删除' });
      if (!choice.confirm) return;
      const { kind, id } = this.data.editor;
      await api('remove', kind, { id });
      this.setData({ editor: null });
      await this.refresh();
    });
  },

  upload() {
    return this.run(async () => {
      const { folder } = this.data;
      let mode;
      try {
        mode = await wx.showActionSheet({ itemList: ['快速上传（压缩照片）', '上传原图（保留画质）'] });
      } catch (error) {
        if (String(error?.errMsg).includes('cancel')) return;
        throw new Error('无法打开上传选项，请重试');
      }
      let files;
      try {
        const choice = await wx.chooseMedia({
          count: 9, mediaType: ['image'], sourceType: ['album', 'camera'],
          sizeType: [mode.tapIndex === 0 ? 'compressed' : 'original']
        });
        files = choice.tempFiles;
      } catch (error) {
        if (String(error?.errMsg).includes('cancel')) return;
        throw new Error('无法打开相册或相机，请检查微信权限');
      }
      if (!files?.length) return;
      const { owner } = await api('identity');
      let saved = 0;
      let completed = 0;
      let index = 0;
      let registrations = Promise.resolve();
      const updateProgress = () => this.setData({
        progress: '已处理 ' + completed + ' / ' + files.length + ' 张，已保存 ' + saved + ' 张'
      });
      updateProgress();

      const uploadNext = async () => {
        while (index < files.length) {
          const file = files[index++];
          try {
            const extension = /\.(jpg|jpeg|png|gif|webp|heic|heif|bmp)$/i.exec(file.tempFilePath)?.[1] || 'jpg';
            const name = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
            const { fileID } = await wx.cloud.uploadFile({
              cloudPath: 'private/' + owner + '/' + folder._id + '/' + name + '.' + extension,
              filePath: file.tempFilePath
            });
            // 同一个内容夹的事务依次提交，避免并发修改父记录。
            const registration = registrations.then(() => api('save', 'photo', { input: { folder: folder._id, fileID } }));
            registrations = registration.catch(() => {});
            await registration;
            saved += 1;
          } catch {
            // 保留可能已提交的照片，避免网络异常时误删。
          } finally {
            completed += 1;
            updateProgress();
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(3, files.length) }, uploadNext));
      try {
        await this.loadPage('photo');
      } catch {
        throw new Error('已确认保存 ' + saved + ' / ' + files.length + ' 张，照片列表刷新失败，请刷新查看。');
      }
      if (saved !== files.length) throw new Error('已确认保存 ' + saved + ' / ' + files.length + ' 张。请刷新并查看照片，再补传缺失的图片。');
      wx.showToast({ title: '已上传 ' + saved + ' 张', icon: 'success' });
    });
  },

  onPhotoTouchStart(e) {
    this.onPhotoTouchEnd();
    this.lastPhotoHold = null;
    if (this.data.busy || e.touches.length !== 1) return;
    const { clientX, clientY } = e.touches[0];
    const id = e.currentTarget.dataset.id;
    const touch = { clientX, clientY, id, held: false };
    touch.timer = setTimeout(() => {
      touch.held = true;
      this.selectPressedPhoto(id);
    }, 500);
    this.photoTouch = touch;
  },

  onPhotoTouchMove(e) {
    if (!this.photoTouch) return;
    const touch = e.touches[0];
    const { clientX, clientY } = this.photoTouch;
    if (e.touches.length !== 1 || !touch ||
        Math.abs(touch.clientX - clientX) > 10 || Math.abs(touch.clientY - clientY) > 10) {
      this.onPhotoTouchEnd();
    }
  },

  onPhotoTouchEnd() {
    if (this.photoTouch) {
      clearTimeout(this.photoTouch.timer);
      if (this.photoTouch.held) this.lastPhotoHold = { id: this.photoTouch.id, time: Date.now() };
    }
    this.photoTouch = null;
  },

  longPressPhoto(e) {
    if (this.photoTouch) {
      clearTimeout(this.photoTouch.timer);
      this.photoTouch.held = true;
    }
    this.selectPressedPhoto(e.currentTarget.dataset.id);
  },

  selectPressedPhoto(id) {
    if (this.data.busy) return;
    this.lastPhotoHold = { id, time: Date.now() };
    const selectedPhotos = { ...this.data.selectedPhotos, [id]: true };
    this.setData({ selectingPhotos: true, selectedPhotos, selectedPhotoCount: Object.keys(selectedPhotos).length });
  },

  previewPhoto(e) {
    const { id } = e.currentTarget.dataset;
    if (this.lastPhotoHold?.id === id && Date.now() - this.lastPhotoHold.time < 350) return;
    if (this.data.selectingPhotos) {
      const selectedPhotos = { ...this.data.selectedPhotos };
      if (selectedPhotos[id]) delete selectedPhotos[id];
      else selectedPhotos[id] = true;
      this.setData({ selectedPhotos, selectedPhotoCount: Object.keys(selectedPhotos).length });
      return;
    }
    const current = e.currentTarget.dataset.url;
    if (!current) return this.reload();
    wx.previewImage({ current, urls: this.data.photos.map(item => item.url).filter(Boolean) });
  },

  clearPhotoSelection() {
    this.setData({ selectingPhotos: false, selectedPhotos: {}, selectedPhotoCount: 0 });
  },

  togglePhotoSelection() {
    if (this.data.busy) return;
    if (this.data.selectingPhotos) this.clearPhotoSelection();
    else this.setData({ selectingPhotos: true });
  },

  removeSelectedPhotos() {
    return this.deletePhotos(Object.keys(this.data.selectedPhotos));
  },

  removePhoto(e) {
    return this.deletePhotos([e.currentTarget.dataset.id]);
  },

  async removeCloudPhotos(photos) {
    const deleted = new Set();
    for (let offset = 0; offset < photos.length; offset += 10) {
      const batch = photos.slice(offset, offset + 10);
      this.setData({ progress: '正在删除照片 ' + (offset + 1) + '–' + (offset + batch.length) + ' / ' + photos.length });
      let results;
      try {
        const response = await wx.cloud.deleteFile({ fileList: batch.map(photo => photo.fileID) });
        results = new Map(response.fileList.map(file => [file.fileID, file.status]));
      } catch {
        continue;
      }
      for (const photo of batch) {
        const status = results.get(photo.fileID);
        if (status !== 0 && status !== -503003) continue;
        try {
          await api('remove', 'photo', { id: photo._id });
          deleted.add(photo._id);
        } catch {
          // 保留照片记录，可重试清理。
        }
      }
    }
    return deleted;
  },

  removeFolder() {
    return this.run(async () => {
      const folder = this.data.folder;
      if (!folder) return;
      const choice = await wx.showModal({
        title: '删除「' + folder.name.slice(0, 16) + (folder.name.length > 16 ? '…' : '') + '」？',
        content: '内容夹及其中的照片和备忘录将从云端删除，无法撤销。',
        confirmText: '删除',
        confirmColor: '#962e32'
      });
      if (!choice.confirm) return;
      await api('prepareDelete', 'folder', { id: folder._id });
      this.setData({ 'folder.deleting': true });
      try {
        const photos = await all('photo', { folder: folder._id });
        const deleted = await this.removeCloudPhotos(photos);
        if (deleted.size !== photos.length) throw new Error('部分照片未能删除，请重试删除内容夹');
        this.setData({ progress: '正在清理备忘录' });
        let result;
        do {
          result = await api('finishDelete', 'folder', { id: folder._id });
        } while (!result.done);
      } catch (error) {
        await this.refresh().catch(() => {});
        throw error;
      }
      this.clearPhotoSelection();
      this.folderCache?.delete(folder._id);
      this.setData({ folder: null, photos: [], notes: [] });
      await this.loadPage('folder');
      wx.showToast({ title: '内容夹已删除', icon: 'success' });
    });
  },

  deletePhotos(ids) {
    if (!ids.length) return;
    return this.run(async () => {
      const chosen = new Set(ids);
      const photos = this.data.photos.filter(photo => chosen.has(photo._id));
      if (!photos.length) return;
      const choice = await wx.showModal({
        title: '删除 ' + photos.length + ' 张照片？',
        content: '所选照片将从拾存云端删除。',
        confirmText: '删除',
        confirmColor: '#962e32'
      });
      if (!choice.confirm) return;
      const deleted = await this.removeCloudPhotos(photos);
      const selectedPhotos = { ...this.data.selectedPhotos };
      deleted.forEach(id => { delete selectedPhotos[id]; });
      const selectedPhotoCount = Object.keys(selectedPhotos).length;
      this.setData({
        photos: this.data.photos.filter(photo => !deleted.has(photo._id)),
        selectedPhotos, selectedPhotoCount,
        selectingPhotos: this.data.selectingPhotos && selectedPhotoCount > 0
      });
      if (deleted.size !== photos.length) {
        throw new Error('已删除 ' + deleted.size + ' 张，剩余 ' + (photos.length - deleted.size) + ' 张可重试');
      }
      wx.showToast({ title: '已删除 ' + deleted.size + ' 张', icon: 'success' });
    });
  },

  saveOriginal(e) {
    return this.run(async () => {
      const { fileID } = this.data.photos.find(item => item._id === e.currentTarget.dataset.id);
      try {
        const { tempFilePath } = await wx.cloud.downloadFile({ fileID });
        await wx.saveImageToPhotosAlbum({ filePath: tempFilePath });
      } catch {
        throw new Error('保存原图失败，请检查相册写入权限和网络');
      }
      wx.showToast({ title: '已保存到相册', icon: 'success' });
    });
  },

  exportText() {
    return this.run(async () => {
      this.setData({ progress: '正在读取个人资料', exportReady: false, exportFileReady: false, exportMessage: '' });
      this.exportContent = '';
      this.exportPath = '';
      let data;
      try {
        data = await Promise.all([all('folder'), all('note'), all('event')]);
      } catch {
        throw new Error('读取云端资料失败，请稍后重新导出');
      }
      this.exportContent = formatExport(...data);
      const filename = '拾存文字资料-' + dayString(new Date()) + '.txt';
      try {
        const fs = wx.getFileSystemManager();
        const filePath = wx.env.USER_DATA_PATH + '/shicun-export.txt';
        fs.writeFileSync(filePath, this.exportContent, 'utf8');
        this.exportPath = filePath;
        this.exportName = filename;
      } catch {
        this.setData({ exportReady: true, exportMessage: '无法生成文件，仍可复制已整理的文字。' });
        return;
      }
      const exportFileReady = typeof wx.shareFileMessage === 'function';
      this.setData({
        exportReady: true, exportFileReady,
        exportMessage: exportFileReady ? '文件已生成。可发送给自己或复制文字。' : '当前微信不支持发送文件，可以复制文字。'
      });
    });
  },

  sendText() {
    if (this.data.busy || !this.exportPath || !this.data.exportFileReady) return;
    this.setData({ exportMessage: '' });
    wx.shareFileMessage({
      filePath: this.exportPath,
      fileName: this.exportName,
      fail: error => {
        if (/cancel/i.test(String(error?.errMsg || ''))) return;
        this.setData({ exportMessage: '微信未能发送这个文件。可以重试，或点击「复制文字」。' });
      }
    });
  },

  copyText() {
    if (this.data.busy || !this.exportContent) return;
    wx.setClipboardData({
      data: this.exportContent,
      success: () => this.setData({ exportMessage: '文字已复制，可以粘贴到备忘录或文档。' }),
      fail: () => this.setData({ exportMessage: '复制失败，请尝试发送文本文件。资料较多时，建议使用文件。' })
    });
  }
});