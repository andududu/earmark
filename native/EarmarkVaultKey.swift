

























import Foundation
import Darwin
import Security

let EXIT_OK: Int32 = 0
let EXIT_MISSING: Int32 = 44
let EXIT_LOCKED: Int32 = 45
let EXIT_DENIED: Int32 = 46
let EXIT_UNAVAILABLE: Int32 = 47
let EXIT_EXISTS: Int32 = 48

let KEY_BYTES = 32
let SELECTOR = try! NSRegularExpression(pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")

func valid(_ value: String) -> Bool {
    let range = NSRange(value.startIndex..., in: value)
    return SELECTOR.firstMatch(in: value, range: range) != nil
}


func privateOutput() -> Bool {
    var info = stat()
    guard fstat(STDOUT_FILENO, &info) == 0 else { return false }
    let kind = info.st_mode & mode_t(S_IFMT)
    return kind == mode_t(S_IFIFO) || kind == mode_t(S_IFSOCK)
}

func emit(_ lines: [String]) -> Never {
    guard privateOutput() else { exit(EXIT_UNAVAILABLE) }
    FileHandle.standardOutput.write(Data((lines.joined(separator: "\n") + "\n").utf8))
    exit(EXIT_OK)
}

func query(service: String, account: String, dataProtection: Bool) -> [String: Any] {
    var attributes: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: account,

        kSecAttrSynchronizable as String: false,
    ]
    if dataProtection {
        attributes[kSecUseDataProtectionKeychain as String] = true
    }
    return attributes
}

func classLabel(_ dataProtection: Bool) -> String {
    return dataProtection ? "data-protection" : "file"
}

func load(service: String, account: String) -> Never {
    for dataProtection in [true, false] {
        var attributes = query(service: service, account: account, dataProtection: dataProtection)
        attributes[kSecReturnData as String] = true
        attributes[kSecMatchLimit as String] = kSecMatchLimitOne



        attributes[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        switch status {
        case errSecSuccess:
            guard let data = result as? Data, data.count == KEY_BYTES else { exit(EXIT_UNAVAILABLE) }
            emit([classLabel(dataProtection), data.base64EncodedString()])
        case errSecItemNotFound, errSecMissingEntitlement:
            continue // not here, or this keychain class is not available to us
        case errSecInteractionNotAllowed, errSecInteractionRequired:
            exit(EXIT_LOCKED)
        case errSecAuthFailed, errSecUserCanceled:
            exit(EXIT_DENIED)
        default:
            exit(EXIT_UNAVAILABLE)
        }
    }
    exit(EXIT_MISSING)
}

func create(service: String, account: String) -> Never {

    guard let line = readLine(strippingNewline: true), line.count <= 64,
          let data = Data(base64Encoded: line), data.count == KEY_BYTES else {
        exit(EXIT_UNAVAILABLE)
    }
    for dataProtection in [true, false] {
        var attributes = query(service: service, account: account, dataProtection: dataProtection)
        attributes[kSecValueData as String] = data
        if dataProtection {


            attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }
        let status = SecItemAdd(attributes as CFDictionary, nil)
        switch status {
        case errSecSuccess:
            emit([classLabel(dataProtection)])
        case errSecDuplicateItem:
            exit(EXIT_EXISTS) // an existing key is never replaced here
        case errSecMissingEntitlement:
            continue
        case errSecInteractionNotAllowed, errSecInteractionRequired:
            exit(EXIT_LOCKED)
        case errSecAuthFailed, errSecUserCanceled:
            exit(EXIT_DENIED)
        default:
            exit(EXIT_UNAVAILABLE)
        }
    }
    exit(EXIT_UNAVAILABLE)
}

func main() -> Never {
    guard privateOutput() else { exit(EXIT_UNAVAILABLE) }
    SecKeychainSetUserInteractionAllowed(false)
    let arguments = Array(CommandLine.arguments.dropFirst())
    guard arguments.count == 5, arguments[1] == "--service", arguments[3] == "--account",
          valid(arguments[2]), valid(arguments[4]) else {
        exit(EXIT_UNAVAILABLE)
    }
    switch arguments[0] {
    case "load": load(service: arguments[2], account: arguments[4])
    case "create": create(service: arguments[2], account: arguments[4])
    default: exit(EXIT_UNAVAILABLE)
    }
}

main()
