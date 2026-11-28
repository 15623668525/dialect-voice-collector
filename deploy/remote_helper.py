#!/usr/bin/env python3
"""通过 SSH/SFTP 操作语料采集服务器；密码从环境变量 SSH_PASS 读取，不落盘。

用法：
  SSH_PASS='...' python deploy/remote_helper.py exec "命令"
  SSH_PASS='...' python deploy/remote_helper.py upload 本地目录 远程目录
  SSH_PASS='...' python deploy/remote_helper.py cat 远程文件
"""
import os
import shlex
import sys
import paramiko

HOST = os.environ.get('SSH_HOST', '')
PORT = int(os.environ.get('SSH_PORT', '0') or 0)
USER = os.environ.get('SSH_USER', 'root')
PASSWORD = os.environ.get('SSH_PASS', '')


def client():
    if not HOST or not PORT:
        raise SystemExit('请设置 SSH_HOST / SSH_PORT 环境变量（部署目标服务器）')
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=PORT, username=USER, password=PASSWORD, timeout=15,
              allow_agent=False, look_for_keys=False)
    return c


def run(c, command, timeout=120):
    stdin, stdout, stderr = c.exec_command(command, timeout=timeout)
    out = stdout.read().decode('utf-8', 'replace')
    err = stderr.read().decode('utf-8', 'replace')
    code = stdout.channel.recv_exit_status()
    return code, out, err


def sftp(c):
    return c.open_sftp()


# 生产数据保护：部署上传时不得用本地空文件覆盖服务器台账/语料/录音/证书。
# 首次部署或确需覆盖时，设置 ALLOW_OVERWRITE_DATA=1 显式放行。
PROTECTED_FILES = {'ledger.jsonl', 'sessions.json', 'corpus.json', 'baselines.json', 'trash.jsonl', 'oplog.jsonl'}
PROTECTED_DIRS = {'recordings', 'cert'}
FORCE = os.environ.get('ALLOW_OVERWRITE_DATA') == '1'


def remote_exists(s, path):
    try:
        s.stat(path)
        return True
    except IOError:
        return False


def upload_dir(s, local, remote):
    try:
        s.stat(remote)
    except IOError:
        s.mkdir(remote)
    for name in os.listdir(local):
        lp = os.path.join(local, name)
        rp = remote.rstrip('/') + '/' + name
        if os.path.isdir(lp):
            if not FORCE and name in PROTECTED_DIRS and remote_exists(s, rp):
                print('跳过生产数据目录: ' + rp)
                continue
            upload_dir(s, lp, rp)
        else:
            if not FORCE and name in PROTECTED_FILES and remote_exists(s, rp):
                print('跳过生产数据文件: ' + rp)
                continue
            s.put(lp, rp)


def main():
    if not PASSWORD:
        print('缺少 SSH_PASS 环境变量', file=sys.stderr)
        sys.exit(2)
    mode = sys.argv[1]
    c = client()
    try:
        if mode == 'exec':
            code, out, err = run(c, sys.argv[2])
            if out:
                print(out, end='')
            if err:
                print('[stderr] ' + err, end='')
            sys.exit(code)
        if mode == 'cat':
            code, out, err = run(c, 'cat ' + shlex.quote(sys.argv[2]))
            print(out, end='')
            if err:
                print('[stderr] ' + err, end='', file=sys.stderr)
            sys.exit(code)
        if mode == 'upload':
            s = sftp(c)
            upload_dir(s, sys.argv[2], sys.argv[3])
            s.close()
            print('上传完成: ' + sys.argv[2] + ' -> ' + sys.argv[3])
            return
        print('未知模式: ' + mode, file=sys.stderr)
        sys.exit(2)
    finally:
        c.close()


if __name__ == '__main__':
    main()
