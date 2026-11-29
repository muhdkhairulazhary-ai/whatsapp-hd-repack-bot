"""Run with Python 3, Node.js and FFmpeg on Linux. Pin with taskset if desired."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import tempfile
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--baseline', type=Path, required=True, help='Checkout of the previous revision with dependencies')
parser.add_argument('--repeats', type=int, default=3)
parser.add_argument('--presets', action='store_true', help='Also benchmark superfast and veryfast at the original bitrate')
options = parser.parse_args()
current = Path(__file__).resolve().parent.parent
baseline = options.baseline.resolve()
ffmpeg = shutil.which('ffmpeg')
node_worker = """
const {repackVideo} = await import(process.argv[1]);
const stages = {};
const result = await repackVideo(process.argv[2], process.argv[3], {
  statusVideo: true, maxOutputBytes: 150000000, onStage(t) {
    stages[t.stage] = (stages[t.stage] || 0) + t.elapsedMs;
  }
});
console.log(JSON.stringify({stages, result}));
"""


def ff(*args):
    return subprocess.run([ffmpeg, *args], check=True, capture_output=True, text=True)


def cgroup_read(name):
    path = Path('/sys/fs/cgroup') / name
    return path.read_text().strip() if path.exists() else None


def check(source, target, metric):
    result = ff('-v', 'info', '-threads', '1', '-i', str(target), '-threads', '1', '-i', str(source),
                '-filter_complex_threads', '1', '-lavfi', f'[0:v][1:v]{metric}', '-an', '-f', 'null', '-')
    pattern = r'All:([0-9.]+)' if metric == 'ssim' else r'VMAF score: ([0-9.]+)'
    return float(re.search(pattern, result.stderr)[1])


def measure(repo, source, target, directory, preset=None):
    env = os.environ.copy()
    if preset:
        env.update(PATH=str(directory) + ':' + env['PATH'], BENCH_PRESET=preset, BENCH_FFMPEG=ffmpeg)
    with tempfile.TemporaryFile(mode='w+') as log:
        started = time.monotonic()
        process = subprocess.Popen(['node', '--input-type=module', '-e', node_worker, (repo / 'src/ffmpeg.js').as_uri(),
                                    str(source), str(target)], stdout=log, env=env)
        _, status, usage = os.wait4(process.pid, 0)
        elapsed = time.monotonic() - started
        process.returncode = os.waitstatus_to_exitcode(status)
        if process.returncode:
            raise RuntimeError('Media pipeline failed')
        log.seek(0)
        data = json.load(log)
        # Linux wait4 includes waited-on descendants. This is the largest
        # process peak across Node and its children, not their aggregate RSS.
        return elapsed, usage.ru_maxrss / 1024, data


with tempfile.TemporaryDirectory(prefix='shelby-v22-bench-') as scratch:
    directory = Path(scratch)
    shim = directory / 'ffmpeg'
    shim.write_text("""#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if '-preset' in args:
    args[args.index('-preset') + 1] = os.environ['BENCH_PRESET']
os.execv(os.environ['BENCH_FFMPEG'], [os.environ['BENCH_FFMPEG'], *args])
""")
    shim.chmod(0o700)
    has_vmaf = re.search(r'\blibvmaf\s', ff('-hide_banner', '-filters').stdout) is not None
    print(json.dumps({'cpuAffinity': sorted(os.sched_getaffinity(0)), 'cpuMax': cgroup_read('cpu.max'),
                      'memoryMax': cgroup_read('memory.max'), 'swapMax': cgroup_read('memory.swap.max'),
                      'ffmpeg': ff('-version').stdout.splitlines()[0],
                      'node': subprocess.check_output(['node', '--version'], text=True).strip(),
                      'vmafAvailable': has_vmaf}), flush=True)
    for name, fps, codec in [('copy-30', 30, 'libx264'), ('hevc-30', 30, 'libx265'), ('hevc-60', 60, 'libx265')]:
        source, target = directory / (name + '.mov'), directory / 'out.mp4'
        keep = ['-x265-params', 'pools=none:frame-threads=1:log-level=error', '-b:v', '3500k',
                '-tag:v', 'hvc1'] if codec == 'libx265' else []
        ff('-v', 'error', '-filter_threads', '1', '-f', 'lavfi', '-i',
           f'testsrc2=size=1080x1920:rate={fps},noise=alls=12:all_seed=123:allf=t+u',
           '-f', 'lavfi', '-i', 'sine=frequency=500', '-t', '4', '-c:v', codec,
           '-preset', 'ultrafast', '-threads:v', '1', '-pix_fmt', 'yuv420p', *keep, '-c:a', 'aac', str(source))
        variants = [('baseline', baseline, None), ('v2.2', current, None)]
        if options.presets and codec == 'libx265':
            variants.extend((preset, baseline, preset) for preset in ['superfast', 'veryfast'])
        samples = {variant[0]: [] for variant in variants}
        for i in range(options.repeats):
            for name_variant, repo, preset in variants[i % len(variants):] + variants[:i % len(variants)]:
                elapsed, rss, data = measure(repo, source, target, directory, preset)
                result = data['result']
                out = result['output']
                assert (out['width'], out['height'], out['fps']) == (1080, 1920, f'{fps}/1')
                assert result['videoMode'] == ('copy' if name == 'copy-30' else 'encode')
                rows = samples[name_variant]
                if not rows:
                    quality = {'ssim': check(source, target, 'ssim'),
                               'vmaf': check(source, target, 'libvmaf') if has_vmaf else None}
                else:
                    quality = rows[0]['quality']
                rows.append({'seconds': elapsed, 'stages': data['stages'], 'rssMiB': rss,
                             'bytes': out['bytes'], 'quality': quality})
        for variant, rows in samples.items():
            print(json.dumps({'fixture': name, 'variant': variant, 'runs': len(rows),
                              'sourceBytes': source.stat().st_size, 'outputBytes': rows[0]['bytes'],
                              'medianSeconds': round(statistics.median(r['seconds'] for r in rows), 3),
                              'medianFFprobeMs': statistics.median(r['stages']['ffprobe'] for r in rows),
                              'medianFFmpegMs': statistics.median(r['stages']['ffmpeg'] for r in rows),
                              'medianVerificationMs': statistics.median(r['stages']['verification'] for r in rows),
                              'maxProcessRssMiB': round(max(r['rssMiB'] for r in rows), 1), **rows[0]['quality']}), flush=True)
