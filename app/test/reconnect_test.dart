import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:lanroom_mobile/discovery.dart';
import 'package:lanroom_mobile/platform.dart';
import 'package:lanroom_mobile/room.dart';

const serviceID = 'a1234567-1234-1234-1234-123456789abc';

class FakeBridge extends AndroidBridge {
  final store = <String, String>{};
  final service = <bool>[];
  int scans = 0;
  Completer<Map<String, dynamic>?>? picker;
  @override
  Future<String?> read(String key) async => store[key];
  @override
  Future<void> write(String key, String value) async => store[key] = value;
  @override
  Future<List<Map<String, dynamic>>> get interfaces async {
    scans++;
    return [];
  }

  @override
  Future<void> keepAlive(bool on, [String? label]) async => service.add(on);
  @override
  Future<void> transferring(bool on) async {}
  @override
  Future<Map<String, dynamic>?> pick() =>
      (picker = Completer<Map<String, dynamic>?>()).future;
}

class FakeServer {
  late final HttpServer http;
  final sockets = <WebSocket>[];
  int infoRequests = 0;
  final requests = <String>[];
  // While set, HTTP requests wait so a reconnect stays in progress.
  Completer<void>? hold;
  Uri get uri => Uri.parse('http://127.0.0.1:${http.port}');
  Future<void> start() async {
    http = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    http.listen((request) async {
      if (request.uri.path == '/ws') {
        sockets.add(await WebSocketTransformer.upgrade(request));
        return;
      }
      requests.add('${request.method} ${request.uri.path}');
      await hold?.future;
      infoRequests++;
      request.response.write(
        jsonEncode({
          'serviceId': serviceID,
          'discoveryVersion': 1,
          'pinRequired': false,
          'authorized': true,
          'port': http.port,
        }),
      );
      await request.response.close();
    });
  }
}

Future<void> until(bool Function() condition) async {
  final deadline = DateTime.now().add(const Duration(seconds: 5));
  while (!condition()) {
    if (DateTime.now().isAfter(deadline)) {
      fail('等待超时');
    }
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
}

void main() {
  late FakeServer server;
  late FakeBridge bridge;
  late Room room;
  setUp(() async {
    server = FakeServer();
    await server.start();
    bridge = FakeBridge();
    room = Room(bridge: bridge);
    await room.attach(FoundServer(serviceID, server.uri));
    // The client can finish the handshake before the server-side upgrade
    // future completes and records the socket.
    await until(() => server.sockets.length == 1);
  });
  tearDown(() async {
    room.dispose();
    await server.http.close(force: true);
  });

  test('连接后启动前台服务，回到前台时不再请求服务器', () async {
    expect(room.connected, isTrue);
    expect(bridge.service, [true]);
    final before = server.infoRequests;
    room.foreground(false);
    room.foreground(true);
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(server.infoRequests, before);
    expect(room.connected, isTrue);
    expect(server.sockets.length, 1);
  });

  test('断线后直接连回原服务器，不重新搜索，保留消息', () async {
    room.messages = [
      {'type': 'message', 'id': 'old'},
    ];
    await server.sockets.single.close();
    await until(() => server.sockets.length == 2 && room.connected);
    expect(bridge.scans, 0);
    expect(room.messages.single['id'], 'old');
    expect(room.status, '已连接');
  });

  test('选择文件期间显示读取状态，取消后恢复', () async {
    final picking = room.pickFile();
    expect(room.picking, isTrue);
    expect(room.transferStatus, '正在读取文件…');
    bridge.picker!.complete(null);
    await picking;
    expect(room.picking, isFalse);
    expect(room.transferStatus, isNull);
    expect(room.pendingUpload, isNull);
  });

  test('选完文件时正在重连，提示等待并在连上后自动上传', () async {
    final dir = await Directory.systemTemp.createTemp('lanroom-pick');
    addTearDown(() => dir.delete(recursive: true));
    final file = File('${dir.path}/a.txt')..writeAsStringSync('hello');
    final picking = room.pickFile();
    // The picker backgrounds the app; the socket drops and the reconnect is
    // still waiting on the server when the chosen file comes back.
    server.hold = Completer<void>();
    await server.sockets.single.close();
    await until(() => !room.connected && room.busy);
    bridge.picker!.complete({
      'path': file.path,
      'name': 'a.txt',
      'size': 5,
      'mime': 'text/plain',
    });
    await picking;
    expect(room.pendingUpload?['name'], 'a.txt');
    expect(room.transferStatus, '等待连接，恢复后自动上传');
    expect(server.requests, isNot(contains('POST /api/uploads')));
    server.hold!.complete();
    server.hold = null;
    await until(() => server.requests.contains('POST /api/uploads'));
    expect(room.connected, isTrue);
  });

  test('直连失败时才回退到局域网搜索', () async {
    final socket = server.sockets.single;
    await server.http.close(force: true);
    await socket.close();
    await until(() => room.status == '自动发现失败');
    expect(room.connected, isFalse);
  });
}
