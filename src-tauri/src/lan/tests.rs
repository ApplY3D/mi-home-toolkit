use super::*;
#[test]
fn state_keeps_only_canonical_values_inside_the_documented_limits() {
    let parse = |values: [&str; 5]| State::full(&values.map(String::from)).unwrap();
    let good = parse(["off", "1", "1700", "16777215", "1"]);
    assert_eq!(
        (good.power, good.bright, good.ct, good.rgb, good.mode),
        (
            Some(false),
            Some(1),
            Some(1700),
            Some(0xffffff),
            Some(Mode::Rgb)
        )
    );
    for bad in [
        ["", "0", "1699", "0", "0"],
        ["ON", "101", "6501", "16777216", "4"],
        ["1", "+5", "04000", "-1", ""],
    ] {
        assert!(State::full(&bad.map(String::from)).is_none());
    }
    assert!(State::full(&["on".into()]).is_none());
    assert!(State::full(&vec![String::new(); 6]).is_none());
}

#[test]
fn only_bounded_absolute_setters_exist() {
    let command = policy::command;
    assert_eq!(
        command(LightField::Power, &json!(false)),
        Some(("set_power", json!(["off", "sudden", 30])))
    );
    assert_eq!(
        command(LightField::Temperature, &json!(6500)),
        Some(("set_ct_abx", json!([6500, "sudden", 30])))
    );
    for (field, value) in [
        (LightField::Power, json!("on")),
        (LightField::Brightness, json!(0)),
        (LightField::Brightness, json!(101)),
        (LightField::Brightness, json!(5.5)),
        (LightField::Temperature, json!(1699)),
        (LightField::Rgb, json!(0)),
        (LightField::Rgb, json!(0x1000000)),
        (LightField::Lan, json!(true)),
        (LightField::BackgroundPower, json!(true)),
    ] {
        assert_eq!(command(field, &value), None);
    }
}
#[test]
fn only_private_ipv4() {
    assert!(policy::address("192.168.1.20").is_some());
    for bad in [
        "",
        "8.8.8.8",
        "127.0.0.1",
        "169.254.1.1",
        "0xc0.168.1.1",
        "192.168.01.1",
        "192.168.1",
        "192.168.1.20:80",
        "::1",
        "bulb.local",
    ] {
        assert_eq!(policy::address(bad), None, "{bad}");
    }
}
#[test]
fn status_requires_matching_token_device_request_timestamp_and_integrity() {
    let codec = Codec::new(1, [1; 16]);
    let signed = codec.encode(100, &json!({"id":7,"result":["on"]}));
    let decode = |data: &[u8]| codec.decode::<Vec<String>>(data, 7, 100);
    assert!(matches!(decode(&signed), Some(Reply::Ok(_))));
    for n in 0..signed.len() {
        assert!(decode(&signed[..n]).is_none())
    }
    for index in [0, 3, 11, 15, 16, 32] {
        let mut bad = signed.clone();
        bad[index] ^= 1;
        assert!(decode(&bad).is_none());
    }
    assert!(codec.decode::<Vec<String>>(&signed, 8, 100).is_none());
    assert!(codec.decode::<Vec<String>>(&signed, 7, 110).is_none());
    assert!(Codec::new(2, [1; 16])
        .decode::<Vec<String>>(&signed, 7, 100)
        .is_none());
    assert!(Codec::new(1, [2; 16])
        .decode::<Vec<String>>(&signed, 7, 100)
        .is_none());
    for invalid in [
        json!({}),
        json!({"id":7,"result":["ok"],"error":{"code":-1}}),
        json!({"id":7,"result":1}),
        json!({"id":7,"result":["ok"],"message":"error"}),
        json!({"id":7,"result":["ok"],"code":-1}),
    ] {
        assert!(decode(&codec.encode(100, &invalid)).is_none());
    }
}
