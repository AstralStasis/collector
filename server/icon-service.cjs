'use strict';

var crypto = require('crypto');
var https = require('https');
var url = require('url');

var WIKI_ICON_PATTERN = /^https:\/\/huiji-public\.huijistatic\.com\/ff14\/uploads\/[a-f0-9]\/[a-f0-9]{2}\/([0-9]{6})\.png$/;
var GAME_ICON_PATTERN = /^ui\/icon\/[0-9]{6}\/([0-9]{6})(?:_hr1)?\.tex$/;
var PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function sourcesFor(assetPath) {
  if (typeof assetPath !== 'string') return [];
  var wiki = WIKI_ICON_PATTERN.exec(assetPath);
  var game = GAME_ICON_PATTERN.exec(assetPath);
  var mount = /^mount:(\d{1,6})$/.exec(assetPath);
  if (!wiki && !game && !mount) return [];
  var id = wiki ? wiki[1] : game ? game[1] : ('000000' + mount[1]).slice(-6);
  var filename = id + '.png';
  var hash = crypto.createHash('md5').update(filename).digest('hex');
  var domestic = 'https://huiji-public.huijistatic.com/ff14/uploads/' + hash[0] + '/' + hash.slice(0, 2) + '/' + filename;
  var sources = wiki ? [assetPath] : [domestic];
  if (sources[0] !== domestic) sources.push(domestic);
  return sources;
}

// Icons stay in bounded memory only; no icon files are read or written.
function createIconService(transport, options) {
  transport = transport || https;
  options = options || {};
  var timeoutMs = options.timeoutMs || 5000;
  var ttlMs = options.ttlMs || 24 * 60 * 60 * 1000;
  var maxEntries = options.maxEntries || 128;
  var maxBytes = options.maxBytes || 8 * 1024 * 1024;
  var maxImageBytes = 512 * 1024;
  var cache = new Map();
  var cacheBytes = 0;
  var pending = Object.create(null);

  function forget(key) {
    var entry = cache.get(key);
    if (entry) cacheBytes -= entry.body.length;
    cache.delete(key);
  }

  function remember(key, image) {
    forget(key);
    if (image.body.length > maxBytes) return;
    while (cache.size && (cache.size >= maxEntries || cacheBytes + image.body.length > maxBytes)) {
      forget(cache.keys().next().value);
    }
    cache.set(key, image);
    cacheBytes += image.body.length;
  }

  function download(targetUrl, callback) {
    var done = false;
    var request;
    var response;
    var timer;
    function finish(error, body) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      callback(error, body);
    }
    function fail(error) {
      finish(error);
      if (response) response.destroy();
      if (request) request.destroy();
    }
    var parsed = new url.URL(targetUrl);
    var target = { protocol: parsed.protocol, hostname: parsed.hostname, path: parsed.pathname + parsed.search,
      headers: { Accept: 'image/png', 'User-Agent': 'EorzeaArchive/1.0', Referer: 'https://ff14.huijiwiki.com/' } };
    timer = setTimeout(function () { fail(new Error('图标服务连接超时')); }, timeoutMs);
    try {
      request = transport.get(target, function (upstream) {
        response = upstream;
        response.on('error', fail);
        response.on('aborted', function () { fail(new Error('图标响应中断')); });
        if (done) return response.destroy();
        if (response.statusCode !== 200 || !/^image\/png(?:\s*;|$)/i.test(response.headers['content-type'] || '')) {
          return fail(new Error('图标来源返回无效响应'));
        }
        if (Number(response.headers['content-length']) > maxImageBytes) return fail(new Error('图标文件超出大小限制'));
        var chunks = [];
        var length = 0;
        response.on('data', function (chunk) {
          if (done) return;
          length += chunk.length;
          if (length > maxImageBytes) return fail(new Error('图标文件超出大小限制'));
          chunks.push(chunk);
        });
        response.on('end', function () {
          if (done) return;
          var body = Buffer.concat(chunks);
          if (body.length < 45 || !body.slice(0, 8).equals(PNG_SIGNATURE) || body.toString('ascii', 12, 16) !== 'IHDR' || body.readUInt32BE(16) < 2 || body.readUInt32BE(20) < 2 || body.toString('ascii', body.length - 8, body.length - 4) !== 'IEND' || (response.headers['content-length'] !== undefined && Number(response.headers['content-length']) !== body.length)) {
            return finish(new Error('图标来源返回无效 PNG'));
          }
          finish(null, body);
        });
      });
      request.on('error', fail);
    } catch (error) {
      fail(error);
    }
  }

  function load(assetPath, callback) {
    var sources = sourcesFor(assetPath);
    if (!sources.length) return callback(new Error('无效的图标地址'));
    var key = sources[0];
    var cached = cache.get(key);
    if (cached && Date.now() - cached.time < ttlMs) {
      cache.delete(key);
      cache.set(key, cached);
      return callback(null, cached);
    }
    if (cached) forget(key);
    if (pending[key]) {
      pending[key].push(callback);
      return;
    }
    pending[key] = [callback];
    function complete(error, image) {
      var callbacks = pending[key];
      delete pending[key];
      if (image) remember(key, image);
      callbacks.forEach(function (waiting) { waiting(error, image); });
    }
    function attempt(index) {
      download(sources[index], function (error, body) {
        if (error) {
          if (index + 1 < sources.length) return attempt(index + 1);
          return complete(new Error('图标服务暂不可用'));
        }
        complete(null, { body: body, time: Date.now(), etag: '"' + crypto.createHash('sha1').update(body).digest('hex') + '"' });
      });
    }
    attempt(0);
  }

  return { load: load };
}

module.exports = { WIKI_ICON_PATTERN: WIKI_ICON_PATTERN, GAME_ICON_PATTERN: GAME_ICON_PATTERN, sourcesFor: sourcesFor, createIconService: createIconService };
