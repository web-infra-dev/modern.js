import {
  getHost,
  getPathname,
  parseCookie,
  parseQuery,
} from '../../src/universal/request';

describe('test ./src/universal/request.ts', () => {
  it('should keep "=" inside cookie values', () => {
    const request = new Request('http://localhost:8080/', {
      headers: { cookie: 'token=YWJjZA==; theme=dark' },
    });

    expect(parseCookie(request)).toEqual({
      token: 'YWJjZA==',
      theme: 'dark',
    });
  });

  it('should parse the query of a request', () => {
    const parse = (url: string) => parseQuery(new Request(url));

    expect(parse('http://localhost:8080/user')).toEqual({});
    expect(parse('http://localhost:8080/user?')).toEqual({});
    expect(parse('http://localhost:8080/user?id=1&name=a%20b')).toEqual({
      id: '1',
      name: 'a b',
    });
    // The last value wins when a key is repeated.
    expect(parse('http://localhost:8080/user?id=1&id=2')).toEqual({ id: '2' });
  });

  it('should get the pathname without the query', () => {
    const pathname = (url: string) => getPathname(new Request(url));

    expect(pathname('http://localhost:8080')).toBe('/');
    expect(pathname('http://localhost:8080/')).toBe('/');
    expect(pathname('https://example.com/user/1?tab=a')).toBe('/user/1');
    expect(pathname('https://example.com/a%20b/c')).toBe('/a%20b/c');
  });

  it('should prefer X-Forwarded-Host and use the first value', () => {
    const host = (headers: Record<string, string>) =>
      getHost(new Request('http://localhost:8080/', { headers }));

    expect(host({ host: 'a.com' })).toBe('a.com');
    expect(host({ host: 'a.com', 'x-forwarded-host': 'b.com' })).toBe('b.com');
    expect(host({ 'x-forwarded-host': 'b.com, c.com' })).toBe('b.com');
    expect(host({})).toBe('undefined');
  });
});
