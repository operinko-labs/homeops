# Stands in for Stalwart, Traefik, Forgejo and LiveKit: answers each connection
# with the address it reached and the client address from the PROXY v2 header.
import ipaddress
import socket
import socketserver
import threading

TCP = [("172.16.8.10", p) for p in (25, 443, 465, 587, 993, 995, 4190)]
TCP += [("172.16.8.11", 443), ("172.16.8.12", 30001), ("172.16.8.20", 22), ("172.16.8.20", 8443)]


class Tcp(socketserver.BaseRequestHandler):
    def handle(self):
        data = self.request.recv(4096)
        client = "no-proxy-header"
        if data[:12] == b"\r\n\r\n\0\r\nQUIT\n":
            if data[12] & 0xF == 0:  # haproxy's own health check
                return
            size = 4 if data[13] >> 4 == 1 else 16
            ip = ipaddress.ip_address(data[16 : 16 + size])
            client = str(getattr(ip, "ipv4_mapped", None) or ip)
        reply = "{}:{} client={}".format(*self.server.server_address[:2], client)
        print(reply, flush=True)
        self.request.sendall(reply.encode() + b"\n")


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


for addr in TCP:
    threading.Thread(target=Server(addr, Tcp).serve_forever).start()

udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
udp.bind(("172.16.8.12", 30002))
while True:
    _, peer = udp.recvfrom(2048)
    udp.sendto(f"rtc from {peer[0]}\n".encode(), peer)
