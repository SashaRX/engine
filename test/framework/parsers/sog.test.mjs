import { expect } from 'chai';
import { strToU8, zipSync } from 'fflate';
import { restore, spy, stub } from 'sinon';

import { WasmModule } from '../../../src/core/wasm-module.js';
import { Asset } from '../../../src/framework/asset/asset.js';
import { SogBundleParser } from '../../../src/framework/parsers/sog-bundle.js';
import { SogParser } from '../../../src/framework/parsers/sog.js';
import { Texture } from '../../../src/platform/graphics/texture.js';
import { http } from '../../../src/platform/net/http.js';
import { GSplatSogData } from '../../../src/scene/gsplat/gsplat-sog-data.js';
import { createApp } from '../../app.mjs';
import { jsdomSetup, jsdomTeardown } from '../../jsdom.mjs';

const BASE_URL = 'http://localhost:3210/static/';
const META_URL = 'assets/splats/meta.json';
const META = {
    version: 2,
    count: 1,
    means: {
        files: ['means_l.webp', 'means_u.webp']
    },
    quats: {
        files: ['quats.webp']
    },
    scales: {
        files: ['scales.webp']
    },
    sh0: {
        files: ['sh0.webp']
    }
};

describe('SogParser', function () {
    let app;

    beforeEach(function () {
        jsdomSetup();

        const base = document.createElement('base');
        base.href = BASE_URL;
        document.head.appendChild(base);

        app = createApp();
    });

    afterEach(function () {
        app?.destroy();
        app = null;

        http.withCredentials = false;
        jsdomTeardown();
        restore();
    });

    it('resolves texture urls from the document base uri', function (done) {
        const parser = new SogParser(app);
        parser.handler = app.loader.getHandler('gsplat');
        const sog = new Asset('sog', 'gsplat', {
            url: META_URL
        });
        const urls = [];
        let removed = false;

        app.assets.add(sog);

        stub(http, 'get').callsFake((url, options, callback) => {
            expect(url).to.equal(META_URL);
            callback(null, META);
        });

        stub(app.assets, 'load').callsFake((texture) => {
            urls.push(texture.file.url);

            if (!removed) {
                removed = true;
                app.assets.remove(sog);
            }

            texture.fire('load', texture);
        });

        parser.load(META_URL, (err, resource) => {
            expect(err).to.equal(null);
            expect(resource).to.equal(null);
            expect(urls).to.deep.equal([
                'http://localhost:3210/static/assets/splats/means_l.webp',
                'http://localhost:3210/static/assets/splats/means_u.webp',
                'http://localhost:3210/static/assets/splats/quats.webp',
                'http://localhost:3210/static/assets/splats/scales.webp',
                'http://localhost:3210/static/assets/splats/sh0.webp'
            ]);
            done();
        }, sog);
    });

    // the bundle is streamed with fetch rather than through the http layer, so the parser has to
    // apply the credentials flag itself. The request is failed as soon as its arguments are recorded.
    [false, true].forEach((withCredentials) => {
        it(`SogBundleParser streams the bundle with credentials ${withCredentials ? 'enabled' : 'disabled'}`, async function () {
            const sog = new Asset('sog', 'gsplat', { url: 'assets/splats/test.sog' });
            app.assets.add(sog);
            http.withCredentials = withCredentials;

            const fetched = stub(global, 'fetch').rejects(new Error('recorded'));
            const parser = new SogBundleParser(app);

            await new Promise((resolve) => {
                parser.load({ load: sog.file.url, original: sog.file.url }, resolve, sog);
            });

            expect(fetched.firstCall.args[0]).to.equal('assets/splats/test.sog');
            expect(fetched.firstCall.args[1].credentials).to.equal(withCredentials ? 'include' : 'same-origin');
        });
    });

    [SogParser, SogBundleParser].forEach((Parser) => {
        it(`${Parser.name} cancels a recovery wait when unloaded during its first load`, async function () {
            const archive = zipSync({ 'meta.json': strToU8(JSON.stringify(META)) }, { level: 0 });
            const sog = new Asset('sog', 'gsplat', {
                url: Parser === SogBundleParser ? 'assets/splats/test.sog' : META_URL,
                contents: archive.buffer
            });
            app.assets.add(sog);

            stub(http, 'get').callsFake((url, options, callback) => callback(null, META));
            const load = app.assets.load;
            stub(app.assets, 'load').callsFake((asset) => {
                if (asset.type === 'texture') {
                    asset.resource = new Texture(app.graphicsDevice, { width: 1, height: 1 });
                    asset.loaded = true;
                    asset.fire('load', asset);
                } else {
                    load.call(app.assets, asset);
                }
            });
            stub(GSplatSogData.prototype, 'prepareCodebook');

            let started;
            const preparing = new Promise((resolve) => {
                started = resolve;
            });
            const prepare = GSplatSogData.prototype.prepareGpuData;
            stub(GSplatSogData.prototype, 'prepareGpuData').callsFake(function () {
                const pending = prepare.call(this);
                started();
                return pending;
            });

            const device = app.graphicsDevice;
            device.loseContext();
            const listenersBefore = device._callbacks.get('devicerestored')?.length ?? 0;
            const loaded = new Promise((resolve, reject) => {
                sog.once('load', resolve);
                sog.once('error', reject);
            });
            app.assets.load(sog);

            await preparing;
            expect(sog.loading).to.equal(true);
            expect(sog.loaded).to.equal(false);
            expect(sog.resources).to.be.empty;
            sog.unload();
            await loaded;
            expect(sog.resource).to.equal(null);
            expect(sog.loading).to.equal(false);
            expect(app.assets.list()).to.deep.equal([sog]);
            expect(app.loader.getFromCache(sog.getFileUrl(), sog.type)).to.equal(undefined);
            expect(device.contextLost).to.be.true;
            expect(device._callbacks.get('devicerestored')?.length ?? 0).to.equal(listenersBefore);
        });

        it(`${Parser.name} fails the load when a texture fails to load`, async function () {
            const meta = { ...META, blind: [{ files: ['blind_0.webp'], fields: [{ name: 'id', type: 'u8' }] }] };
            const archive = zipSync({ 'meta.json': strToU8(JSON.stringify(meta)) }, { level: 0 });
            const sog = new Asset('sog', 'gsplat', {
                url: Parser === SogBundleParser ? 'assets/splats/test.sog' : META_URL,
                contents: archive.buffer
            });
            app.assets.add(sog);

            stub(http, 'get').callsFake((url, options, callback) => callback(null, meta));
            const load = app.assets.load;
            stub(app.assets, 'load').callsFake((asset) => {
                if (asset.type !== 'texture') {
                    load.call(app.assets, asset);
                } else if (asset.name === 'blind_0.webp') {
                    asset.fire('error', 'decode failed', asset);
                } else {
                    asset.resource = new Texture(app.graphicsDevice, { width: 1, height: 1 });
                    asset.loaded = true;
                    asset.fire('load', asset);
                }
            });

            const err = await new Promise((resolve, reject) => {
                sog.once('load', () => reject(new Error('loaded')));
                sog.once('error', resolve);
                app.assets.load(sog);
            });
            expect(err).to.contain('blind_0.webp');
            expect(err).to.contain('decode failed');
            expect(sog.resources).to.be.empty;
            expect(app.assets.list()).to.deep.equal([sog]);
        });

        it(`${Parser.name} fails the load instead of hanging when the meta is malformed`, async function () {
            // the previous object shape of meta.blind
            const meta = { ...META, blind: { name: 'id', bytes: 1, files: ['blind.webp'] } };
            const archive = zipSync({ 'meta.json': strToU8(JSON.stringify(meta)) }, { level: 0 });
            const sog = new Asset('sog', 'gsplat', {
                url: Parser === SogBundleParser ? 'assets/splats/test.sog' : META_URL,
                contents: archive.buffer
            });
            app.assets.add(sog);

            stub(http, 'get').callsFake((url, options, callback) => callback(null, meta));
            const load = app.assets.load;
            stub(app.assets, 'load').callsFake((asset) => {
                if (asset.type === 'texture') {
                    asset.resource = new Texture(app.graphicsDevice, { width: 1, height: 1 });
                    asset.loaded = true;
                    asset.fire('load', asset);
                } else {
                    load.call(app.assets, asset);
                }
            });

            const err = await new Promise((resolve, reject) => {
                sog.once('load', () => reject(new Error('loaded')));
                sog.once('error', resolve);
                app.assets.load(sog);
            });
            expect(String(err)).to.contain('TypeError');
        });
    });

    it('fails the load instead of hanging when the ZSTD decoder module fails to load', async function () {
        // zstd compressed integer blind data, whose decoder module fails to load
        WasmModule.setConfig('ZstdDecoderModule', { glueUrl: 'zstd.js', wasmUrl: 'zstd.wasm', errorHandler() {} });
        const appendChild = document.body.appendChild.bind(document.body);
        stub(document.body, 'appendChild').callsFake((node) => {
            if (node.tagName === 'SCRIPT') {
                setTimeout(() => node.onerror(), 0);
                return node;
            }
            return appendChild(node);
        });

        const meta = { ...META, version: 3, blind: [{ files: ['blind_0.bin'], format: 'r32u', compression: 'zstd' }] };
        const sog = new Asset('sog', 'gsplat', { url: META_URL });
        app.assets.add(sog);
        stub(http, 'get').callsFake((url, options, callback) => {
            callback(null, url.endsWith('blind_0.bin') ? new ArrayBuffer(4) : meta);
        });
        const load = app.assets.load;
        stub(app.assets, 'load').callsFake((asset) => {
            if (asset.type !== 'texture') {
                load.call(app.assets, asset);
            } else {
                asset.resource = new Texture(app.graphicsDevice, { width: 1, height: 1 });
                asset.loaded = true;
                asset.fire('load', asset);
            }
        });

        let err;
        try {
            err = await Promise.race([
                new Promise((resolve, reject) => {
                    sog.once('load', () => reject(new Error('loaded')));
                    sog.once('error', resolve);
                    app.assets.load(sog);
                }),
                new Promise((resolve, reject) => {
                    setTimeout(() => reject(new Error('the load did not settle')), 1000);
                })
            ]);
        } finally {
            // the module state is static, so leave the decoder unregistered for other tests
            WasmModule.setConfig('ZstdDecoderModule', null);
        }
        expect(String(err)).to.contain('ZSTD decoder');
        expect(sog.resources).to.be.empty;
    });

    // Loads of zstd compressed integer blind data, two per parser, wait in parallel on one ZSTD
    // decoder module load, and the first of each pair is unloaded meanwhile. `settle(script)` loads
    // or fails the module's script. Resolves, per parser, with how the unloaded and the kept load
    // settled: `{ event: 'load', resource }` or `{ event: 'error', err }`.
    const loadUnloadedWhileZstdLoads = async (parsers, settle) => {
        WasmModule.setConfig('ZstdDecoderModule', { glueUrl: 'zstd.js', wasmUrl: 'zstd.wasm', errorHandler() {} });
        const scripts = [];
        const appendChild = document.body.appendChild.bind(document.body);
        stub(document.body, 'appendChild').callsFake((node) => {
            if (node.tagName === 'SCRIPT') {
                scripts.push(node);
                return node;
            }
            return appendChild(node);
        });
        const requests = spy(WasmModule, 'getInstance');

        const meta = {
            ...META,
            version: 3,
            means: { ...META.means, mins: [0, 0, 0], maxs: [1, 1, 1] },
            blind: [{
                files: ['blind_0.bin'],
                format: 'r32u',
                compression: 'zstd',
                fields: [{ name: 'id', type: 'uint', channel: 'R', bits: 32 }]
            }]
        };
        const archive = zipSync({
            'meta.json': strToU8(JSON.stringify(meta)),
            'blind_0.bin': new Uint8Array(4)
        }, { level: 0 });
        const pairs = parsers.map(Parser => ['unloaded', 'kept'].map((name) => {
            const sog = new Asset(`${Parser.name}-${name}`, 'gsplat', {
                url: Parser === SogBundleParser ? `assets/splats/${name}.sog` : `assets/splats/${name}/meta.json`,
                contents: archive.buffer
            });
            app.assets.add(sog);
            return sog;
        }));

        stub(http, 'get').callsFake((url, options, callback) => {
            callback(null, url.endsWith('blind_0.bin') ? new ArrayBuffer(4) : meta);
        });
        const load = app.assets.load;
        stub(app.assets, 'load').callsFake((asset) => {
            if (asset.type !== 'texture') {
                load.call(app.assets, asset);
            } else {
                asset.resource = new Texture(app.graphicsDevice, { width: 1, height: 1 });
                asset.loaded = true;
                asset.fire('load', asset);
            }
        });
        stub(GSplatSogData.prototype, 'prepareCodebook');
        stub(GSplatSogData.prototype, 'prepareGpuData').resolves();

        const settled = pairs.map(pair => Promise.all(pair.map(sog => Promise.race([
            new Promise((resolve) => {
                sog.once('load', () => resolve({ event: 'load', resource: sog.resource }));
                sog.once('error', err => resolve({ event: 'error', err }));
                app.assets.load(sog);
            }),
            new Promise((resolve, reject) => {
                setTimeout(() => reject(new Error(`the load of ${sog.name} did not settle`)), 1000);
            })
        ]))));

        try {
            // every load waits on the one decoder module load
            await new Promise((resolve) => {
                const poll = () => (requests.callCount < 2 * parsers.length ? setTimeout(poll, 0) : resolve());
                poll();
            });
            expect(scripts).to.have.lengthOf(1);

            pairs.forEach(([unloaded]) => unloaded.unload());
            settle(scripts[0]);
            return (await Promise.all(settled)).map(([unloaded, kept]) => ({ unloaded, kept }));
        } finally {
            WasmModule.setConfig('ZstdDecoderModule', null);
        }
    };

    [SogParser, SogBundleParser].forEach((Parser) => {
        it(`${Parser.name} completes a load unloaded while the ZSTD decoder module fails to load without an error`, async function () {
            const [{ unloaded, kept }] = await loadUnloadedWhileZstdLoads([Parser], script => script.onerror());

            expect(unloaded.event).to.equal('load');
            expect(unloaded.resource).to.equal(null);
            expect(kept.event).to.equal('error');
            expect(String(kept.err)).to.contain('ZSTD decoder');
        });
    });

    // The module state is static and a loaded instance stays, so this runs after every test that
    // needs the ZSTD decoder module to load or fail, and covers both parsers in one load.
    it('completes loads unloaded while the ZSTD decoder module loads without a resource', async function () {
        const results = await loadUnloadedWhileZstdLoads([SogParser, SogBundleParser], (script) => {
            window.ZstdDecoderModule = () => Promise.resolve({
                decompress: (src, size) => new Uint8Array(size)
            });
            script.onload();
        });

        for (const { unloaded, kept } of results) {
            expect(unloaded.event).to.equal('load');
            expect(unloaded.resource).to.equal(null);
            expect(kept.event).to.equal('load', String(kept.err));
            expect(kept.resource).to.not.equal(null);
        }
    });

    // Nothing cancels an in-flight request, so a load callback can run after app.destroy(). That
    // drops the asset registry before it marks the graphics device destroyed, leaving a window where
    // app.assets is null while the device still looks alive - which used to throw out of
    // _shouldAbort rather than aborting the load.
    describe('#_shouldAbort', function () {

        const parsers = () => [new SogParser(app), new SogBundleParser(app)];

        it('does not abort while the asset is registered and the device is alive', function () {
            const asset = new Asset('sog', 'gsplat', { url: META_URL });
            app.assets.add(asset);

            for (const parser of parsers()) {
                expect(parser._shouldAbort(asset, false)).to.equal(false);
                expect(parser._shouldAbort(asset, true)).to.equal(true, 'unloaded wins');
            }
        });

        it('aborts rather than throwing once the app has dropped its asset registry', function () {
            const asset = new Asset('sog', 'gsplat', { url: META_URL });
            const device = app.graphicsDevice;

            for (const parser of parsers()) {
                // app.destroy() nulls assets before it destroys the device, so this state is real
                parser.app = { assets: null, graphicsDevice: device };
                expect(() => parser._shouldAbort(asset, false)).to.not.throw();
                expect(parser._shouldAbort(asset, false)).to.equal(true);
            }
        });

        it('aborts when the graphics device is gone or destroyed', function () {
            const asset = new Asset('sog', 'gsplat', { url: META_URL });
            app.assets.add(asset);

            for (const parser of parsers()) {
                parser.app = { assets: app.assets, graphicsDevice: { _destroyed: true } };
                expect(parser._shouldAbort(asset, false)).to.equal(true);

                parser.app = { assets: app.assets, graphicsDevice: null };
                expect(parser._shouldAbort(asset, false)).to.equal(true);
            }
        });

        it('aborts when the asset is no longer registered', function () {
            const asset = new Asset('sog', 'gsplat', { url: META_URL });

            for (const parser of parsers()) {
                expect(parser._shouldAbort(asset, false)).to.equal(true);
            }
        });
    });
});
