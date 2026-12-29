import { describe, expect, it } from 'vitest';
import { knowsLanguage } from '../../src/viewer-page/text-highlight';
import { isLogName, languageOf } from '../../src/viewer-page/text-names';

describe('isLogName', () => {
  it.each([
    'app.log', 'nohup.out', 'b1234.output', 'job.err', 'APP.LOG', 'app.log.1', 'app.log.2026-12-29', 'app.log-20261229',
    'app.log.2026-12-29T10:00:00', 'app.log.old', 'app.2026-12-29.log', 'syslog', 'syslog.1', 'error_log', 'access-log', 'access_log-20261229',
    '/var/log/system.log', 'C:\\logs\\app.log',
  ])('%s is a log', (name) => {
    expect(isLogName(name)).toBe(true);
  });

  it.each(['log', 'catalog', 'login.ts', 'app.log.txt', 'changelog', 'logs/app.ts', 'my.log/readme', '.log', 'app.log.gz', 'main.go.1', 'blog.ts'])('%s is not', (name) => {
    expect(isLogName(name)).toBe(false);
  });
});

describe('languageOf', () => {
  it.each([
    ['src/main.ts', 'typescript'], ['App.TSX', 'typescript'], ['a.mjs', 'javascript'], ['a.py', 'python'], ['a.h', 'cpp'], ['a.c', 'c'],
    ['a.toml', 'ini'], ['package.json', 'json'], ['events.jsonl', 'json'], ['fix.patch', 'diff'], ['icon.svg', 'xml'], ['App.vue', 'xml'],
    ['Dockerfile', 'dockerfile'], ['Dockerfile.dev', 'dockerfile'], ['Makefile', 'makefile'], ['CMakeLists.txt', 'cmake'], ['x.cmake', 'cmake'],
    ['.bashrc', 'bash'], ['.env', 'ini'], ['.env.local', 'ini'], ['nginx.conf', 'nginx'], ['build.gradle', 'groovy'], ['a.ps1', 'powershell'],
    ['run.bat', 'dos'], ['a.proto', 'protobuf'], ['a.dart', 'dart'], ['a.scala', 'scala'], ['a.exs', 'elixir'], ['a.hs', 'haskell'], ['a.tex', 'latex'],
    ['C:\\src\\main.rs', 'rust'],
  ])('%s is %s', (name, language) => {
    expect(languageOf(name, '')).toBe(language);
    expect(knowsLanguage(language)).toBe(true);
  });

  it.each([
    ['#!/bin/sh', 'bash'], ['#!/usr/bin/env node', 'javascript'], ['#!/usr/bin/env -S python3.12 -u', 'python'], ['#! /usr/bin/perl -w', 'perl'],
    ['#!/usr/bin/env FOO=1 ruby\r', 'ruby'],
  ])('tells a file without an extension by %s', (line, language) => {
    expect(languageOf('run', line)).toBe(language);
  });

  it('leaves logs, unknown names and other first lines plain', () => {
    expect(languageOf('build.log', '#!/bin/sh')).toBeNull();
    expect(languageOf('app.log.1', '')).toBeNull();
    expect(languageOf('notes.txt', 'import x from "y"')).toBeNull();
    expect(languageOf('LICENSE', 'MIT License')).toBeNull();
    expect(languageOf('run', '#!/opt/unknown')).toBeNull();
    expect(languageOf('run', '#!/usr/bin/env')).toBeNull();
    expect(languageOf('constructor', '')).toBeNull();
    expect(languageOf('a.constructor', '#!/bin/constructor')).toBeNull();
  });
});
