import axios from 'axios';
import logger from '@/utils/logger.js';
import { getApiBaseUrl } from '@/utils/environment.js';
import { OAuthConfigService } from '@/services/auth/oauth-config.service.js';
import { buildSharedOAuthInitQuery } from '@/services/auth/shared-oauth.service.js';
import type { GitHubUserInfo, GitHubEmailInfo, OAuthUserData } from '@/types/auth.js';
import { OAuthProvider } from './base.provider.js';
import { isVerifiedClaim } from './email-verification.js';

/**
 * GitHub OAuth Service
 * Handles all GitHub OAuth operations including URL generation, token exchange, and user info retrieval
 */
export class GitHubOAuthProvider implements OAuthProvider {
  private static instance: GitHubOAuthProvider;

  private constructor() {
    // Initialize OAuth helpers if needed
  }

  public static getInstance(): GitHubOAuthProvider {
    if (!GitHubOAuthProvider.instance) {
      GitHubOAuthProvider.instance = new GitHubOAuthProvider();
    }
    return GitHubOAuthProvider.instance;
  }

  /**
   * Generate GitHub OAuth authorization URL
   */
  async generateOAuthUrl(
    state?: string,
    additionalParams?: Record<string, string>
  ): Promise<string> {
    const oAuthConfigService = OAuthConfigService.getInstance();
    const config = await oAuthConfigService.getConfigByProvider('github');

    if (!config) {
      throw new Error('GitHub OAuth not configured');
    }

    const selfBaseUrl = getApiBaseUrl();

    if (config?.useSharedKey) {
      if (!state) {
        logger.warn('Shared GitHub OAuth called without state parameter');
        throw new Error('State parameter is required for shared GitHub OAuth');
      }
      // Use shared keys if configured
      const cloudBaseUrl = process.env.CLOUD_API_HOST || 'https://api.insforge.dev';
      const redirectUri = `${selfBaseUrl}/api/auth/oauth/shared/callback/${state}`;
      const response = await axios.get(
        `${cloudBaseUrl}/auth/v1/shared/github?${buildSharedOAuthInitQuery(redirectUri, state)}`,
        {
          headers: {
            'Content-Type': 'application/json',
          },
        }
      );
      const sharedAuthUrl = response.data.auth_url || response.data.url;
      if (!sharedAuthUrl) {
        throw new Error('Shared GitHub OAuth did not return an authorization URL');
      }
      const authUrl = new URL(sharedAuthUrl);
      Object.entries(additionalParams ?? {}).forEach(([key, value]) => {
        if (!authUrl.searchParams.has(key)) {
          authUrl.searchParams.set(key, value);
        }
      });
      return authUrl.toString();
    }

    logger.debug('GitHub OAuth Config (fresh from DB):', {
      clientId: config.clientId ? 'SET' : 'NOT SET',
    });

    const authUrl = new URL('https://github.com/login/oauth/authorize');
    authUrl.searchParams.set('client_id', config.clientId ?? '');
    authUrl.searchParams.set('redirect_uri', `${selfBaseUrl}/api/auth/oauth/github/callback`);
    authUrl.searchParams.set('scope', config.scopes ? config.scopes.join(' ') : 'user:email');
    if (state) {
      authUrl.searchParams.set('state', state);
    }
    Object.entries(additionalParams ?? {}).forEach(([key, value]) => {
      if (!authUrl.searchParams.has(key)) {
        authUrl.searchParams.set(key, value);
      }
    });

    return authUrl.toString();
  }

  /**
   * Exchange GitHub code for access token
   */
  async exchangeCodeToToken(code: string): Promise<string> {
    const oAuthConfigService = OAuthConfigService.getInstance();
    const config = await oAuthConfigService.getConfigByProvider('github');

    if (!config) {
      throw new Error('GitHub OAuth not configured');
    }

    try {
      logger.info('Exchanging GitHub code for token', {
        hasCode: !!code,
        clientId: config.clientId?.substring(0, 10) + '...',
      });

      const clientSecret = await oAuthConfigService.getClientSecretByProvider('github');
      const selfBaseUrl = getApiBaseUrl();
      const response = await axios.post(
        'https://github.com/login/oauth/access_token',
        {
          client_id: config.clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: `${selfBaseUrl}/api/auth/oauth/github/callback`,
        },
        {
          headers: {
            Accept: 'application/json',
          },
        }
      );

      if (!response.data.access_token) {
        throw new Error('Failed to get access token from GitHub');
      }

      return response.data.access_token;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response) {
        logger.error('GitHub token exchange failed', {
          status: error.response.status,
          error: error.response.data,
        });
        throw new Error(`GitHub OAuth error: ${JSON.stringify(error.response.data)}`);
      }
      throw error;
    }
  }

  /**
   * Get GitHub user info
   */
  async getUserInfo(accessToken: string): Promise<GitHubUserInfo> {
    try {
      const userResponse = await axios.get('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });

      const profileEmail: string = userResponse.data.email || '';
      const { email, verified, lookupFailed } = await this.getEmail(accessToken, profileEmail);

      return {
        id: userResponse.data.id,
        login: userResponse.data.login,
        name: userResponse.data.name,
        email,
        email_verified: verified,
        ...(lookupFailed ? { email_lookup_failed: true } : {}),
        avatar_url: userResponse.data.avatar_url,
      };
    } catch (error) {
      logger.error('GitHub user info retrieval failed:', error);
      throw new Error(`Failed to get GitHub user info: ${error}`);
    }
  }

  /**
   * True when GitHub refused `/user/emails` because the app was not granted `user:email`.
   * Trying again cannot help, so the email is simply unverified. Rate limits also use 403
   * and are not matched here.
   */
  private isEmailAccessDenied(error: unknown): boolean {
    if (!axios.isAxiosError(error)) {
      return false;
    }
    const message = (error.response?.data as { message?: unknown } | undefined)?.message;
    return (
      error.response?.status === 404 ||
      (error.response?.status === 403 &&
        typeof message === 'string' &&
        message.startsWith('Resource not accessible'))
    );
  }

  /**
   * Pick an address GitHub reports as verified, else an unverified one. Only
   * `/user/emails` carries that flag; the profile email alone is not evidence.
   */
  private async getEmail(
    accessToken: string,
    profileEmail: string
  ): Promise<{ email: string; verified: boolean; lookupFailed?: boolean }> {
    const emails: GitHubEmailInfo[] = [];
    try {
      const perPage = 100;
      // The page limit only guards against a response that never ends
      for (let page = 1; page <= 10; page++) {
        const response = await axios.get('https://api.github.com/user/emails', {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          params: { per_page: perPage, page },
          timeout: 5000,
        });
        if (!Array.isArray(response.data)) {
          throw new Error('Unexpected response from GitHub /user/emails');
        }
        emails.push(...response.data);
        if (response.data.length < perPage) {
          break;
        }
      }
    } catch (error) {
      // Already-linked users must still be able to sign in, so report this instead of throwing
      const lookupFailed = !this.isEmailAccessDenied(error);
      logger.warn('Could not read GitHub email addresses', {
        error: error instanceof Error ? error.message : String(error),
        lookupFailed,
      });
      return { email: profileEmail, verified: false, lookupFailed };
    }

    const verified = emails.filter((entry) => isVerifiedClaim(entry.verified) && entry.email);
    const chosen =
      verified.find((entry) => entry.email.toLowerCase() === profileEmail.toLowerCase()) ??
      verified.find((entry) => entry.primary) ??
      verified[0];
    if (chosen) {
      return { email: chosen.email, verified: true };
    }
    const claimed = profileEmail || emails.find((entry) => entry.primary)?.email || '';
    return { email: claimed, verified: false };
  }

  /**
   * Handle GitHub OAuth callback
   */
  async handleCallback(payload: { code?: string; token?: string }): Promise<OAuthUserData> {
    if (!payload.code) {
      throw new Error('No authorization code provided');
    }

    const accessToken = await this.exchangeCodeToToken(payload.code);
    const githubUserInfo = await this.getUserInfo(accessToken);

    // Transform GitHub user info to generic format
    const userName = githubUserInfo.name || githubUserInfo.login;
    return {
      provider: 'github',
      providerId: githubUserInfo.id.toString(),
      email: githubUserInfo.email || '',
      emailVerified: isVerifiedClaim(githubUserInfo.email_verified),
      emailLookupFailed: githubUserInfo.email_lookup_failed === true,
      userName,
      avatarUrl: githubUserInfo.avatar_url || '',
      identityData: githubUserInfo,
    };
  }

  /**
   * Handle shared callback payload transformation
   */
  handleSharedCallback(payloadData: Record<string, unknown>): OAuthUserData {
    const providerId = String(payloadData.providerId ?? '');
    const name = String(payloadData.name ?? '');
    const login = String(payloadData.login ?? '');
    const email = String(payloadData.email ?? '');
    const avatar = String(payloadData.avatar ?? '');

    const userName = name || login;

    return {
      provider: 'github',
      providerId,
      email,
      emailVerified: isVerifiedClaim(payloadData.emailVerified),
      userName,
      avatarUrl: avatar,
      identityData: payloadData,
    };
  }
}
