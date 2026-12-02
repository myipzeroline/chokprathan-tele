<?php
// Minimal client for the merchant API (PHP 7.4+, ext-curl). Copy into your website backend.
//
//   $aba = new AbaPayClient('https://abax.chokprathan.com', 'mk_...', 'sk_...');
//   $r = $aba->createPayment('12.50', 'USD');                // order_ref: a UUIDv7 made by the server
//   // save $r['data']['order_ref'] and $r['data']['id'] with your order, then:
//   header('Location: ' . $r['data']['pay_url']);           // or show $r['data']['qr_image_url']
//   $p = $aba->getPayment($r['data']['id'], 25);             // waits up to 25 s for the payment
//
// Webhook receiver:
//   $event = AbaPayClient::verifyWebhook($webhookSecret, file_get_contents('php://input'),
//       $_SERVER['HTTP_X_WEBHOOK_TIMESTAMP'] ?? '', $_SERVER['HTTP_X_WEBHOOK_SIGNATURE'] ?? '');
//   if ($event['type'] === 'payment.paid') { /* mark order $event['data']['order_ref'] paid, once */ }
//   if ($event['type'] === 'payment.unlinked') { /* staff undid a wrong link: order is unpaid again (status 'cancelled') */ }
//   http_response_code(200);
//
// Keep the secret on the server only.

final class AbaPayClient
{
    private string $baseUrl;
    private string $keyId;
    private string $secret;

    public function __construct(string $baseUrl, string $keyId, string $secret)
    {
        $this->baseUrl = rtrim($baseUrl, '/');
        $this->keyId = $keyId;
        $this->secret = $secret;
    }

    /** Signs and sends one request; $path includes the query string exactly as sent. */
    public function request(string $method, string $path, ?array $body = null, ?string $idempotencyKey = null): array
    {
        $raw = $body === null ? '' : json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        $ts = (string) time();
        $nonce = bin2hex(random_bytes(16)); // new for every request, also for retries
        $base = "v1:$ts:$nonce:$method:$path:" . hash('sha256', $raw);
        $headers = [
            'X-Api-Key: ' . $this->keyId,
            'X-Timestamp: ' . $ts,
            'X-Nonce: ' . $nonce,
            'X-Signature: v1=' . hash_hmac('sha256', $base, $this->secret),
        ];
        if ($raw !== '') $headers[] = 'Content-Type: application/json';
        if ($idempotencyKey !== null) $headers[] = 'Idempotency-Key: ' . $idempotencyKey;

        $ch = curl_init($this->baseUrl . $path);
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 70,
        ]);
        if ($raw !== '') curl_setopt($ch, CURLOPT_POSTFIELDS, $raw);
        $res = curl_exec($ch);
        if ($res === false) throw new RuntimeException('network error: ' . curl_error($ch));
        $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
        $json = json_decode($res, true);
        if ($status >= 400) {
            throw new RuntimeException(($json['error'] ?? 'error') . ': ' . ($json['message'] ?? "HTTP $status"), $status);
        }
        return $json;
    }

    /** $orderRef null = the server assigns a UUIDv7 (recommended); $extra: account_id, ttl_sec, customer_ref, return_url, metadata */
    public function createPayment(string $amount, string $currency = 'USD', ?string $orderRef = null, array $extra = []): array
    {
        $body = array_merge(['amount' => $amount, 'currency' => $currency], $orderRef !== null ? ['order_ref' => $orderRef] : [], $extra);
        return $this->request('POST', '/v1/payments', $body, bin2hex(random_bytes(16)));
    }

    public function getPayment(string $id, int $wait = 0): array
    {
        return $this->request('GET', '/v1/payments/' . rawurlencode($id) . ($wait ? "?wait=$wait" : ''));
    }

    public function findByOrder(string $orderRef, int $wait = 0): array
    {
        $q = http_build_query(array_filter(['order_ref' => $orderRef, 'wait' => $wait ?: null]), '', '&', PHP_QUERY_RFC3986);
        return $this->request('GET', '/v1/payments?' . $q);
    }

    public function cancelPayment(string $id): array
    {
        return $this->request('POST', '/v1/payments/' . rawurlencode($id) . '/cancel');
    }

    public static function verifyWebhook(string $secret, string $rawBody, string $timestamp, string $signature, int $tolerance = 300): array
    {
        if (abs(time() - (int) $timestamp) > $tolerance) throw new RuntimeException('webhook timestamp too old');
        $expected = 'sha256=' . hash_hmac('sha256', $timestamp . '.' . $rawBody, $secret);
        if (!hash_equals($expected, $signature)) throw new RuntimeException('bad webhook signature');
        return json_decode($rawBody, true);
    }
}
