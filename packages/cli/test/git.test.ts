import { execFileSync } from 'child_process'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { slugifyBranch } from '../src/util/deployment'
import { currentBranch } from '../src/util/git'

describe('current branch', () => {
	const cwd = process.cwd()
	let root: string

	const git = (...args: string[]) => {
		return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
			cwd: root,
			encoding: 'utf8',
		}).trim()
	}

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), 'awsless-git-'))
		git('init', '-q', '-b', 'main')
		git('commit', '-q', '--allow-empty', '-m', 'first')
		git('commit', '-q', '--allow-empty', '-m', 'second')
		process.chdir(root)
	})

	afterAll(async () => {
		process.chdir(cwd)
		await rm(root, { recursive: true, force: true })
	})

	// The deploy may itself run in CI, which sets these.
	beforeEach(() => {
		for (const name of ['GITHUB_HEAD_REF', 'GITHUB_REF_NAME', 'CI_COMMIT_REF_NAME', 'BRANCH_NAME']) {
			vi.stubEnv(name, '')
		}
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		git('checkout', '-q', 'main')
	})

	it('should name the branch that is checked out', () => {
		expect(currentBranch()).toBe('main')
	})

	it('should name the branch whose tip a detached checkout is at', () => {
		git('branch', 'feature/pin')
		git('checkout', '-q', '--detach', 'main')

		// With several branches at the commit, git lists them by name & the first wins.
		expect(currentBranch()).toBe('feature/pin')
		expect(slugifyBranch(currentBranch())).toBe('feature-pin')

		git('branch', '-q', '-D', 'feature/pin')
	})

	it('should name a remote branch when no local one is at the commit', () => {
		git('update-ref', 'refs/remotes/origin/release/v2', 'main~1')
		git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/v2')
		git('checkout', '-q', '--detach', 'main~1')

		expect(currentBranch()).toBe('release/v2')

		git('update-ref', '-d', 'refs/remotes/origin/HEAD')
		git('update-ref', '-d', 'refs/remotes/origin/release/v2')
	})

	it('should call a checkout without any branch at its commit detached, never HEAD', () => {
		git('checkout', '-q', '--detach', 'main~1')

		expect(currentBranch()).toBe('detached')
	})

	it('should take the branch CI names over the one git finds', () => {
		vi.stubEnv('GITHUB_HEAD_REF', 'feature/ci')
		git('checkout', '-q', '--detach', 'main')

		expect(currentBranch()).toBe('feature/ci')
	})
})
