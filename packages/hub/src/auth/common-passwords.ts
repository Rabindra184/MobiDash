/**
 * Passwords refused at sign-up and reset, compared lowercase. Drawn from the widely published
 * lists of most-used passwords. The minimum length is 12, so entries shorter than that can never
 * be reached by the policy on their own; they are kept so the list stays a faithful common-password
 * list, and the long entries (the ones that matter) are mostly the usual suffix and padding
 * variants of the short ones. This is a floor, not a breach database.
 */
const LIST = `
123456 password 12345678 qwerty 123456789 12345 1234 111111 1234567 dragon 123123 baseball abc123
football monkey letmein 696969 shadow master 666666 qwertyuiop 123321 mustang 1234567890 michael
654321 superman 1qaz2wsx 7777777 121212 000000 qazwsx 123qwe killer trustno1 jordan jennifer zxcvbnm
asdfgh hunter buster soccer harley batman andrew tigger sunshine iloveyou 2000 charlie robert thomas
hockey ranger daniel starwars klaster 112233 george computer michelle jessica pepper 1111 zxcvbn 555555
11111111 131313 freedom 777777 pass maggie 159753 aaaaaa ginger princess joshua cheese amanda summer
love ashley nicole chelsea biteme matthew access yankees 987654321 dallas austin thunder taylor matrix
minecraft william corvette hello martin heather secret fucker merlin diamond 1234qwer gfhjkm hammer
silver 222222 88888888 anthony justin test bailey q1w2e3r4t5 patrick internet scooter orange 11111
golfer cookie richard samantha bigdog guitar jackson whatever mickey chicken sparky snoopy maverick
phoenix camaro sexy peanut morgan welcome falcon cowboy ferrari samsung andrea smokey steelers joseph
mercedes dakota arsenal eagles melissa boomer booboo spider nascar monster tigers yellow xxxxxx
123123123 gateway marina diablo bulldog qwer1234 compaq purple hardcore banana junior hannah 123654
porsche lakers iceman money cowboys 987654 london tennis 999999 ncc1701 coffee scooby 0000 miller
boston q1w2e3r4 fuckoff brandon yamaha chester mother forever johnny edward 333333 oliver redsox
player nikita knight fender barney midnight please brandy chicago badboy iwantu slayer rangers
charles angel flower bigdaddy rabbit wizard bigdick jasper enter rachel chris steven winner adidas
victoria natasha 1q2w3e4r jasmine winter prince panties marine ghbdtn fishing cocacola casper james
232323 raiders 888888 marlboro gandalf asdfasdf crystal 87654321 12344321 sexsex golden blowme
bigtits 8675309 panther lauren angela bitch spanky thx1138 angels madison winston shannon mike
toyota blowjob jordan23 canada sophie Timothy
password1 password12 password123 password1234 password12345 password123456 password1234567
password12345678 passw0rd passw0rd123 p@ssw0rd p@ssword p@ssw0rd123 p@55w0rd pa55word pa55w0rd
admin admin123 admin1234 admin12345 admin123456 administrator administrator1 adminadmin adminadmin1
root root123 rootroot toor changeme changeme123 changeit letmein1 letmein123 letmein12345 welcome1
welcome12 welcome123 welcome1234 welcome12345 welcome2020 welcome2021 welcome2022 welcome2023
welcome2024 welcome2025 test123 test1234 test12345 testtest testing123 testing1234 guest guest123
guest1234 default default123 default1234 qwerty1 qwerty12 qwerty123 qwerty1234 qwerty12345
qwerty123456 qwertyuiop1 qwertyuiop12 qwertyuiop123 qwertyuiopasdfghjkl qwertyuiopasdf
asdfghjkl asdfghjkl1 asdfghjkl123 asdfghjklqwer asdfghjkl12 zxcvbnm123 zxcvbnm1234 zxcvbnmasdfg
1qaz2wsx3edc 1qaz2wsx3edc4rfv 1q2w3e4r5t 1q2w3e4r5t6y 1q2w3e4r5t6y7u 1qazxsw23edc qazwsxedc
qazwsxedcrfv qazwsxedc123 zaq12wsx zaq1zaq1 zaq12wsxcde 1234qwer1234 qwer1234qwer qwer4321
123456789012 1234567890123 12345678901234 123456789123 123456789a 123456789abc 12345678910
1234567891 123456abc 123456abcd abcd1234 abcd12345 abcdefgh abcdefghi abcdefghij abcdefghijk
abcdefghijkl abcdefghijklm abc123456 abc1234567 abcabcabcabc abc123abc123 aaaaaaaaaaaa aaaaaaaaaaaaa
111111111111 1111111111111 000000000000 0000000000000 111222333444 123123123123 121212121212
112233445566 11223344556677 123456654321 123454321 12345678987654321 987654321012 98765432123456789
111111111 1111111111 11111111111 222222222 2222222222 22222222222 222222222222 333333333 3333333333
444444444 4444444444 555555555 5555555555 666666666 6666666666 777777777 7777777777 888888888
8888888888 999999999 9999999999 0123456789 01234567890 012345678901 0987654321 09876543210
1234554321 1357924680 13579246 135792468 147258369 159357456 159753456 1472583690 1593572468
iloveyou1 iloveyou12 iloveyou123 iloveyou1234 iloveyou12345 iloveyou2 iloveyou! iloveyou69
iloveyou2000 iloveyoutoo iloveyousomuch iloveyou123456 ilovemyself ilovemyfamily iloveu iloveu123
ilovegod ilovesex ilovemom ilovedad ilovehim ilovemyjob loveyou loveyou123 loveyou1234 loveyou12345
loveme loveme123 loveme1234 lovelove lovelove123 loveyoulots lovelife love1234 love12345 love123456
princess1 princess12 princess123 princess1234 princess12345 sunshine1 sunshine12 sunshine123 sunshine1234
football1 football12 football123 football1234 baseball1 baseball12 baseball123 basketball basketball1
basketball123 soccer123 soccer1234 hockey123 monkey1 monkey12 monkey123 monkey1234 monkey12345
dragon1 dragon12 dragon123 dragon1234 dragon12345 dragonball master1 master12 master123 master1234
superman1 superman123 superman1234 batman1 batman123 batman1234 spiderman spiderman1 spiderman123
starwars1 starwars123 starwars1234 pokemon pokemon1 pokemon123 pokemon1234 minecraft1 minecraft123
minecraft1234 fortnite fortnite1 fortnite123 roblox roblox123 robloxroblox
trustno1 trustno123 trustno1234 trustnoone trustnoone1 whatever1 whatever123 whatever1234 nothing123
letmeinletmein letmeinnow letmein2020 letmein2021 letmein2022 letmein2023 letmein2024 letmein2025
iamthebest iamthebest123 iloveyou4ever ihateyou ihateyou123 fuckyou fuckyou1 fuckyou123 fuckyou12345
fuckyou2 fuckyoubitch fuckthis fuckme fuckoff1 fuckoff123 blahblahblah blahblah blahblah123
changeme1 changeme12 changeme1234 changeme12345 changethis changethis123 changethispassword
pleasechangeme pleasechange pleaseletmein pleaseletmein1 passwordpassword passwordpassword1
passwordpassword123 password!234 password@123 password@1234 password#123 password$123 password!123
password!1234 password!@#$ password0 password00 password01 password02 password007 password69
password2000 password2001 password2010 password2020 password2021 password2022 password2023
password2024 password2025 password2026 password1! password1# password1@ password111 password1111
password11111 password123! password123@ password123# pass1234 pass12345 pass123456 pass1234567
pass12345678 pass@123 pass@1234 pass@word1 passwords passwords1 passwords123 passwordis passwordd
mypassword mypassword1 mypassword12 mypassword123 mypassword1234 mypass mypass123 mypass1234
mypasswordis newpassword newpassword1 newpassword123 newpass123 newpass1234 oldpassword secretpassword
secret123 secret1234 secret12345 supersecret supersecret1 supersecret123 topsecret topsecret1
yourpassword yourpassword1 thepassword thepassword1 thisisapassword thisisapassword1 thisismypassword
thisisatest thisisatest123 iamgroot iamgroot123 iloveyou! trustme123 helloworld helloworld1
helloworld123 helloworld1234 hello123 hello1234 hello12345 hellohello hellohello123 hellothere
hellothere1 helloworld! hi123456 hi1234567 hihihihihihi
asdf1234 asdf12345 asdf123456 asdfasdf1 asdfasdf12 asdfasdf123 asdfasdfasdf asdfghjk asdfghjkl;
qazwsx123 qazwsx1234 qazwsx12345 qazwsx123456 qweasd qweasd123 qweasdzxc qweasdzxc123 qwe123
qwe12345 qwe123456 qwe123qwe qwe123qwe123 qwerty123qwerty qwertyqwerty qwertyqwerty1 qwertyqwerty123
qwertz qwertz123 qwertzuiop azerty azerty123 azertyuiop azertyuiop123 azerty1234 1azerty
football2020 football2021 football2022 football2023 football2024 football2025 summer2020 summer2021
summer2022 summer2023 summer2024 summer2025 summer2026 winter2020 winter2021 winter2022 winter2023
winter2024 winter2025 winter2026 spring2020 spring2021 spring2022 spring2023 spring2024 spring2025
spring2026 autumn2020 autumn2021 autumn2022 autumn2023 autumn2024 autumn2025 autumn2026 fall2023
fall2024 fall2025 monday123 sunday123 january2024 january2025 january2026 february2025 march2025
april2025 may2025 june2025 july2025 august2025 september2025 october2025 november2025 december2025
company123 company1234 companyname company2024 company2025 qwerty2024 qwerty2025 admin2024 admin2025
admin2026 root2024 root2025 test2024 test2025 temp123 temp1234 temp12345 temppassword temppass123
tempuser123 default2024 default2025 user123 user1234 user12345 username username1 username123
usuario123 contrasena contrasena1 contrasena123 motdepasse motdepasse1 passwort passwort1 passwort123
senha123 senha1234 senha12345 123senha parola123 hasło123 haslo123 haslo1234 пароль parol123 parola
xenon xenon123 xenon1234 xenon12345 xenonxenon xenonxenon1 xenonhub xenonhub123 xenonhub1234
xenonadmin xenonadmin1 xenonadmin123 xenon-admin xenonorchestrator xenonorchestrator1
appium appium123 appium1234 appiumappium device123 devicefarm devicefarm1 devicelab devicelab123
android android123 android1234 iphone iphone123 iphone1234 iphone12345 apple123 apple1234 apple12345
google123 google1234 google12345 facebook facebook1 facebook123 twitter123 instagram instagram1
instagram123 youtube123 netflix123 amazon123 microsoft microsoft1 microsoft123 windows windows1
windows123 windows1234 linux123 ubuntu ubuntu123 ubuntu1234 docker123 kubernetes kubernetes1
postgres postgres1 postgres123 postgres1234 postgrespassword mysql mysql123 mysqlpassword
mongodb mongodb123 redis123 redispassword database database1 database123 databasepassword
jenkins jenkins123 github123 gitlab123 bitbucket123 sysadmin sysadmin1 sysadmin123 superadmin
superadmin1 superadmin123 supervisor supervisor1 manager manager1 manager123 manager1234 operator
operator1 operator123 service service123 service1234 support support123 support1234 helpdesk
helpdesk1 helpdesk123 office123 office1234 server123 server1234 serverpassword network123 network1234
computer1 computer12 computer123 computer1234 computer12345 internet1 internet123 internet1234
login123 login1234 login12345 loginlogin signin123 letmein! open123 opensesame opensesame1 sesame
opensesame123 abracadabra abracadabra1 shazam1234 trustno1! mustang1 mustang123 mustang1234 ranger1
ranger123 harley123 harley1234 jordan123 jordan1234 michael1 michael123 michael1234 jennifer1
jennifer123 jessica1 jessica123 jessica1234 ashley1 ashley123 ashley1234 daniel1 daniel123 daniel1234
andrew123 andrew1234 matthew1 matthew123 matthew1234 joshua1 joshua123 joshua1234 thomas1 thomas123
thomas1234 charlie1 charlie123 charlie1234 tigger1 tigger123 tigger1234 shadow1 shadow12 shadow123
shadow1234 killer1 killer123 killer1234 hunter1 hunter12 hunter123 hunter1234 buster1 buster123
buster1234 soccer1 soccer12 pepper1 pepper123 pepper1234 ginger1 ginger123 ginger1234 cheese1
cheese123 cheese1234 cookie1 cookie123 cookie1234 banana1 banana123 banana1234 purple1 purple123
purple1234 orange1 orange123 orange1234 yellow1 yellow123 yellow1234 silver1 silver123 silver1234
golden1 golden123 golden1234 diamond1 diamond123 diamond1234 flower1 flower123 flower1234
angel123 angel1234 angel12345 butterfly butterfly1 butterfly123 rainbow rainbow1 rainbow123
sweetheart sweetheart1 babygirl babygirl1 babygirl123 lovely123 lovers123 forever123 forever1234
foreverlove friends friends123 friends1234 family123 family1234 mother123 father123 sister123
brother123 happy123 happy1234 happy12345 lucky123 lucky1234 lucky12345 magic123 magic1234
freedom1 freedom123 freedom1234 liberty123 victory123 winner123 winner1234 champion champion1
champion123 warrior warrior123 warrior1234 samurai123 ninja123 ninja1234 killer12345 destroyer
terminator terminator1 terminator2 predator123 transformer matrix123 matrix1234 neo12345 trinity
trinity123 gandalf1 gandalf123 hobbit123 frodo123 harrypotter harrypotter1 harrypotter123 hogwarts
hogwarts1 hermione hermione1 dumbledore dumbledore1 pikachu pikachu1 pikachu123 mario123 mario1234
nintendo nintendo1 nintendo123 playstation playstation1 playstation123 xbox360 xbox12345 gamer123
gamer1234 gaming123 gaming1234 zelda123 sonic123 pacman123 tetris123 mickey123 mickey1234
donald123 disney123 disney1234 snoopy123 snoopy1234 barbie123 hellokitty hellokitty1 hellokitty123
chocolate chocolate1 chocolate123 chocolate1234 strawberry strawberry1 strawberry123 pineapple
pineapple1 pineapple123 blueberry blueberry1 cupcake cupcake1 cupcake123 icecream icecream1
icecream123 hamburger pizza123 pizza1234 pizzapizza pizzapizza1 coffee123 coffee1234 cocacola1
cocacola123 pepsi123 beer1234 beerbeer vodka123 whiskey whiskey123 tequila tequila123 marijuana
marijuana1 weed420 weed4201 420420 420420420 blaze420 blazeit420 sex12345 sexy1234 sexy12345
sexygirl sexygirl1 sexyboy sexyboy1 sexylady sexymama 1sexy 69696969 696969696969 6969696969
1234567a 1234567b 123456a 123456q 123456qw 123456qwe 123456qwer 123456qwerty 123456789q 123456789qwe
123456789qaz 123456789aa 1234567aa 1234567qwe 12345qwert 12345qwerty 12345qwert1 12345abcde 12345abc
123qweasd 123qweasdzxc 123qweasd123 123qwe123 123qwe123qwe 123qwerty 123qwerty123 123abc123
123abc1234 123abcabc 123asdasd 123asdfgh 123asdf 123zxc123 123zxcvbn 123456zxc 123456asd 123456asdf
123456asdfgh 123456789asd 1234abcd 1234abcd1234 1234asdf 1234asdfasdf 12341234 1234123412
123412341234 12121212 1212121212 1313131313 11112222 111122223333 11223344 112233112233 22334455
123123qwe 123123123123123 123123abc 123123asd 123321123 1233211233 321321321 321321 321654 321654987
147147147 147852369 258258258 258456 258852 369369369 741852963 741741741 789456 789456123
789456123789 7894561230 852456 951753 951753852 951753456 963852741 987456321 987654321a
987654321abc 98765432 9876543210 1029384756 1q2w3e 1q2w3e123 1q2w3e4r5 1q2w3e4r5t6y7u8i
1q2w3e4r1q2w3e4r 1q1q1q1q 1q1q1q1q1q1q 1qaz1qaz 1qaz2wsx3edc4rfv 1qaz2wsx3edc4rfv5tgb zxcvbnm,
zxcvbnmzxcvbnm zxcasdqwe zxcasdqwe123 zxczxczxc zxczxczxczxc zxc123zxc123 asdasdasd asdasdasdasd
asdasd123 asdqwe asdqwe123 asdqweasd qweqweqwe qweqweqweqwe qwertyuiopasd qwertyuiop123456
qazqazqaz qazqazqazqaz wsxwsxwsx edcedcedc rfvrfvrfv tgbtgbtgb aaaaaaaaa aaaaaaaaaa aaaaaaaaaaa
bbbbbbbbbbbb cccccccccccc dddddddddddd zzzzzzzzzzzz xxxxxxxxxxxx abababababab abcdabcdabcd
abcabcabc abcabcabcabc aabbccddeeff aabbccddee aabbcc112233 qqqqqqqqqqqq wwwwwwwwwwww
`;

export const COMMON_PASSWORDS: ReadonlySet<string> = new Set(
  LIST.split(/\s+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean),
);
