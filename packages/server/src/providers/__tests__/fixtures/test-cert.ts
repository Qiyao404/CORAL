/**
 * 单测专用的自签证书（只有公钥部分；私钥生成后即已销毁，所以它谁也冒充不了）。
 * 用途：验证"模型配置带自己的 CA 证书"这条通路——证书要原样交给传输层、主机名校验照常进行。
 * 不是任何真实部署的证书：主题 CN=coral-unit-test。
 */
export const TEST_CERT_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIIDFTCCAf2gAwIBAgIUNHssfYOha165NphnihYawju5v2gwDQYJKoZIhvcNAQEL",
  "BQAwGjEYMBYGA1UEAwwPY29yYWwtdW5pdC10ZXN0MB4XDTI2MTIxNzAzMDQ1MFoX",
  "DTM2MTIxNDAzMDQ1MFowGjEYMBYGA1UEAwwPY29yYWwtdW5pdC10ZXN0MIIBIjAN",
  "BgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqJTDuQzP9DYczEiTkJBIeW1+QfEQ",
  "B+Mx+yNZKgNg9D2YYJCAi/nIfezQtL5vqc3jrJssz+SRR3PRLZAeJLplG4JVk8uh",
  "5N4lWpxnBNBdDq8DQDXLc6OLkwAXN1WGnQ59NwtooqmxJSrpUluH9QkBVU/+uH8M",
  "9LHaKXmYZI7VTTvdE494orswJi9nr531H4L0z0DJwLcC+Jy5ejBAwuZDp2dLv53s",
  "px2ZDQu5YGipvtEP8piyvLJGxgReRV/B8m3l4t17gnu/l/39jQ+I6OECTpSTacYI",
  "c5uOXPHBxBZEM5ny2RxavSryhG93bMnR4eIduJUFr2EOSTjDg6FxnSlw3wIDAQAB",
  "o1MwUTAdBgNVHQ4EFgQUdd9BMdJjst0jEebjnqykt+tSMcYwHwYDVR0jBBgwFoAU",
  "dd9BMdJjst0jEebjnqykt+tSMcYwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0B",
  "AQsFAAOCAQEAIcn/JUkZjXzeIwygKUySz3Q4FSFbqN/HdyNaTefKs8+yU3uGkBGh",
  "uvFYx4MTGqzrr8qKBD9k88iENX6xWK37T+Icqs7KyN6n7QikR16oSNRsSghhjpUn",
  "0Fa6NesDxVypvVN9njp1jQpz2tCUn0swVa153Vdkfuj9TmxSx/P+c9n1smSmC8uD",
  "KW2p/sm3MHQPFKd3hAPq0svcw4VgW275wqooHmzuw7Rr/1NRh4NwRFJua2LC+7Rf",
  "19GP6qPGb3NQcJhv9NvtChJ8W3EVGdzygdJubq9J+46w8kxOz61mgTv++ShIKfpU",
  "SNx9BobJ0Sk/yzl3qKyPbjf0aWUu+76YmA==",
  "-----END CERTIFICATE-----",
].join('\n');
